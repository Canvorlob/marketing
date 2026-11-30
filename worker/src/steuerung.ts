/**
 * Marketing-Steuerung nach dem Regelwerk (claude/cockpit-regelwerk.md, Stand 27.11.2026).
 *
 * Rechnet einmal täglich (Cron) bzw. auf Anforderung und legt das Ergebnis in KV ab.
 * Die Seite steuerung.html liest nur /steuerung.json.
 *
 * Bausteine (alle intern aufgerufen, kein Key nötig):
 *  - /meta/insights.json  (7 Tage Klick, 14 Tage + Vorperiode, Kampagne/Ad)
 *  - /meta/ads.json       (Ziel-Link je Anzeige)
 *  - /meta/activities.json (letzte Budgetänderung je Kampagne → 3-Tage-Sperre)
 *  - Shopify sales je Bestellung × Produkt (eigener Abruf, Tages-Cache) → Kategorie aus Sevio
 *  - /config.json, /aktion.json (Altrouten: variable Kosten, Aktionszeitraum)
 */

import { fetchGraphPage, MetaUsage } from "./meta-graph.ts";
import { GRAPH_VERSION } from "./meta-insights.ts";
import SEVIO from "./sevio-kategorien.json";
import { shopifyQlAll, type ShopifyEnv } from "./shopify.ts";

/** Einzige Quelle für Kategorien: Sevio (Produkt → Kategorie). Stand siehe sevio-kategorien.json. */
const SEV = SEVIO as unknown as { _stand: string; handle: Record<string, string>; productId: Record<string, string> };
export const OHNE = "Ohne Sevio-Kategorie";
/**
 * Marketing-Töpfe: Sevio-Kategorien, die für die Werbesteuerung zusammengezählt werden (Can, 30.11.2026).
 * Sevio selbst bleibt unverändert.
 */
export const TOEPFE: Record<string, string> = {
  "Geschirrset": "Geschirr",
  "Geschirracc": "Geschirr",
  "Vorratsgläser/Aufbewahrung": "Vorratsgläser",
};
const topf = (k: string | null | undefined): string | null => (k ? TOEPFE[k] ?? k : null);
const katOfHandle = (h: string | null | undefined): string | null => topf(h ? SEV.handle[h.toLowerCase()] : null);
const katOfProductId = (id: string | null | undefined): string | null => topf(id ? SEV.productId[String(id).replace(/\D/g, "")] : null);

export const STEUERUNG_PATH = "/steuerung.json";
const KV_RESULT = "steu:v8:result"; // Version hochzählen = Neuberechnung nach Code-Änderung
const KV_LINKMAP = "steu:v5:linkmap";
const KV_HALTEN = "steu:v1:halten";
const SHOP = "https://7oclock.de";

// ---- Regelwerk-Parameter (Änderungen nur mit Freigabe von Can) ----
export const RULES = {
  shopQuote: 0.25,          // Marketingquote Shop
  metaFaktor: 1.3,          // Annahme bis Lift-Test Januar 2027
  vat: 1.19,                // Meta meldet Brutto-Bestellwert
  windowDays: 14,
  minKaeufeHoch: 10,
  runterAbSpend: 300,
  runterUnterKaeufe: 5,
  minAlterTage: 7,
  haltenMaxTage: 7,
  schritt: 0.15,            // 15–20 %, wir schlagen 15 % vor
  sperreTage: 3,
  anpassungstage: [1, 3, 5], // Mo, Mi, Fr
  notbremseCent: 0.25,
  allgemeinSchwelle: 0.6,   // Collection gilt als Kategorie, wenn ≥60 % der Produkte dazugehören
};

const ALLGEMEIN = "Allgemein";
const ALLGEMEIN_HANDLES = new Set(["alle-produkte", "all", "black-sale", "sale", "bestseller", "frontpage", "neuheiten", "new", "angebote", "geschenke", "weihnachten"]);

type Env = { KV: KVNamespace; [k: string]: unknown };
type Fetcher = (path: string) => Promise<any>;

interface Kat {
  name: string;
  umsatz: number;        // Netto 28 Tage
  db: number;            // Deckungsbeitrag-Quote vor Werbung
  faktor: number;        // Hauptartikel-Faktor
  erlaubt: number;       // erlaubte Werbequote (normiert auf 25 % Shop)
  gewinnschwelle: number;
  spend14: number;
  umsatzMeta14: number;  // Meta-Umsatz netto × Meta-Faktor
  quote14: number | null;
  ampel: "gruen" | "gelb" | "rot" | null;
  kampagnen: number;
}

// ---------------------------------------------------------------- Helfer
const day = (d: Date) => d.toISOString().slice(0, 10);
function berlinToday(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(now));
}
function shift(iso: string, n: number): string {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return day(d);
}
function weekdayBerlin(iso: string): number { return new Date(iso + "T12:00:00Z").getUTCDay(); }
const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10000) / 10000;

export function handleFromLink(link: string | null): { kind: "product" | "collection" | "home" | "extern" | "none"; handle?: string } {
  if (!link) return { kind: "none" };
  let u: URL;
  try { u = new URL(link); } catch { return { kind: "none" }; }
  if (!/7oclock\.de$/i.test(u.hostname)) return { kind: "extern" };
  const parts = u.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p).toLowerCase());
  const pi = parts.indexOf("products");
  if (pi >= 0 && parts[pi + 1]) return { kind: "product", handle: parts[pi + 1] };
  const ci = parts.indexOf("collections");
  if (ci >= 0 && parts[ci + 1]) return { kind: "collection", handle: parts[ci + 1] };
  return { kind: "home" };
}

/** Bevorzugt das echte Ziel (Shop-Link) vor dem Instagram-Permalink. */
function destinationOf(ad: any): string | null {
  const c = ad?.creative ?? {};
  const o = c.object_story_spec ?? {};
  const cand = [
    o.link_data?.link,
    o.link_data?.child_attachments?.find((x: any) => x?.link)?.link,
    o.video_data?.call_to_action?.value?.link,
    o.template_data?.link,
    ...(c.asset_feed_spec?.link_urls ?? []).map((u: any) => u?.website_url),
  ];
  for (const l of cand) if (typeof l === "string" && /7oclock\.de/i.test(l)) return l;
  return cand.find((l) => typeof l === "string") ?? null;
}

let linkFehler: string | null = null;
let lookupFehler: string[] = [];
async function fetchAdLinks(env: Env, ids: string[]): Promise<Record<string, string | null>> {
  linkFehler = null;
  const out: Record<string, string | null> = {};
  const token = String(env.META_TOKEN ?? "");
  const usage = new MetaUsage();
  const fields = "creative{object_story_spec{link_data{link,child_attachments{link}},video_data{call_to_action},template_data{link}},asset_feed_spec{link_urls}}";
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const acc = String(env.META_ACCOUNT ?? "").replace(/^act_/, "");
    const params = new URLSearchParams({
      fields: "id," + fields, limit: "100",
      filtering: JSON.stringify([{ field: "id", operator: "IN", value: batch }]),
    });
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/act_${acc}/ads?${params.toString()}`;
    try {
      const res = await fetchGraphPage<{ data?: any[] }>(token, url, usage);
      for (const id of batch) out[id] = null;
      for (const ad of res?.data ?? []) out[ad.id] = destinationOf(ad);
    } catch (e) { linkFehler = String((e as Error)?.message ?? e).slice(0, 300); for (const id of batch) out[id] = null; }
  }
  return out;
}

// ------------------------------------------------- Link → Kategorie (Storefront)
async function categoryOfLink(env: Env, link: string | null, map: Record<string, string>): Promise<string> {
  const h = handleFromLink(link);
  if (h.kind === "home" || h.kind === "none" || h.kind === "extern") return ALLGEMEIN;
  const key = `${h.kind}:${h.handle}`;
  if (map[key]) return map[key];
  let cat = ALLGEMEIN;
  let ok = false;
  const headers = { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; 7oclock-steuerung/1.0)" };
  try {
    if (h.kind === "product") {
      const direct = katOfHandle(h.handle);
      if (direct) { cat = direct; ok = true; }
      else {
        const r = await fetch(`${SHOP}/products/${h.handle}.js`, { headers });
        if (r.ok) { const p: any = await r.json(); ok = true; cat = katOfProductId(String(p?.id ?? "")) ?? ALLGEMEIN; }
        else if (r.status === 404) ok = true;
        else lookupFehler.push(`${key}: HTTP ${r.status}`);
      }
    } else if (ALLGEMEIN_HANDLES.has(h.handle!)) {
      ok = true;
    } else {
      const r = await fetch(`${SHOP}/collections/${h.handle}/products.json?limit=250`, { headers });
      if (r.ok) {
        ok = true;
        const j: any = await r.json();
        const types: Record<string, number> = {};
        for (const p of j?.products ?? []) { const g = katOfHandle(p?.handle) ?? katOfProductId(String(p?.id ?? "")); if (g) types[g] = (types[g] ?? 0) + 1; }
        const total = Object.values(types).reduce((a, b) => a + b, 0);
        const top = Object.entries(types).sort((a, b) => b[1] - a[1])[0];
        if (top && total > 0 && top[1] / total >= RULES.allgemeinSchwelle) cat = top[0];
      } else if (r.status === 404) ok = true;
      else lookupFehler.push(`${key}: HTTP ${r.status}`);
    }
  } catch (e) { lookupFehler.push(`${key}: ${String((e as Error)?.message ?? e).slice(0, 80)}`); }
  if (ok) map[key] = cat; // Fehlschläge nicht merken, nächster Lauf versucht es neu
  return cat;
}

// ------------------------------------------------- Bestellungen je Produkt (Shopify)
interface PLine { productId: string; title: string; net: number; quantity: number; unitCost: number | null }
interface POrder { id: string; day: string; lines: PLine[] }

/**
 * Lädt Bestelltage aus dem KV-Cache; höchstens `maxNew` Tage werden pro Lauf neu bei Shopify abgefragt
 * (Cloudflare begrenzt die externen Abrufe je Lauf). Nachts kommt so nur der jeweils neue Tag dazu.
 */
export async function loadProductOrders(env: Env, since: string, until: string, today: string, maxNew = 4): Promise<{ orders: POrder[]; missingDays: string[] }> {
  const orders: POrder[] = [];
  const missingDays: string[] = [];
  let fresh = 0;
  for (let d = until; d >= since; d = shift(d, -1)) {
    const cached = await env.KV.get(dayKey(d));
    if (cached) { orders.push(...JSON.parse(cached)); continue; }
    if (fresh >= maxNew) { missingDays.push(d); continue; }
    fresh++;
    try { orders.push(...await loadProductDay(env, d, today)); } catch { missingDays.push(d); }
  }
  return { orders, missingDays };
}

const dayKey = (day: string) => `steu:od:v1:${day}`;

async function loadProductDay(env: Env, day: string, today: string): Promise<POrder[]> {
  const key = dayKey(day);
  const rows = await shopifyQlAll(env as unknown as ShopifyEnv,
    `FROM sales SHOW net_sales, net_items_sold, cost_of_goods_sold GROUP BY order_id, product_id, product_title SINCE ${day} UNTIL ${day}`);
  const map = new Map<string, POrder>();
  for (const r of rows as any[]) {
    const id = String(r.order_id ?? "").replace(/\D/g, "");
    if (!id) continue;
    const o = map.get(id) ?? { id, day, lines: [] };
    const qty = Number(r.net_items_sold) || 0, cogs = Number(r.cost_of_goods_sold) || 0;
    o.lines.push({ productId: String(r.product_id ?? "").replace(/\D/g, ""), title: String(r.product_title ?? ""), net: Number(r.net_sales) || 0, quantity: qty, unitCost: cogs > 0 && qty > 0 ? cogs / qty : null });
    map.set(id, o);
  }
  const out = [...map.values()];
  await env.KV.put(key, JSON.stringify(out), { expirationTtl: day < today ? 40 * 86400 : 900 });
  return out;
}

// ---------------------------------------------------------------- Hauptrechnung
export async function computeSteuerung(env: Env, get: Fetcher, now = Date.now()): Promise<any> {
  const today = berlinToday(now);
  const until = shift(today, -1);
  const since = shift(until, -(RULES.windowDays - 1));
  const since28 = shift(until, -27);
  const hinweise: string[] = [];

  const ins = await get(`/meta/insights.json?since=${since}&until=${until}&level=all`);
  const acts = await get(`/meta/activities.json`).catch(() => null);
  const cfg = await get(`/config.json`).catch(() => ({}));
  const aktion = await get(`/aktion.json`).catch(() => ({}));
  const ordersRes = await loadProductOrders(env, since28, until, today, 2);
  if (!ins?.levels) throw new Error("Meta-Daten nicht verfügbar: " + JSON.stringify(ins).slice(0, 200));
  if (!ordersRes?.orders) throw new Error("Bestelldaten nicht verfügbar: " + JSON.stringify(ordersRes).slice(0, 200));
  if (ordersRes.missingDays.length) hinweise.push(`Bestelldaten unvollständig (${ordersRes.missingDays.length} Tage fehlen) – wird beim nächsten Lauf nachgeladen.`);
  const ohne: Record<string, { titel: string; umsatz: number }> = {};

  // ---- 1) Kategorien aus Bestellungen: Umsatz, DB, Hauptartikel-Faktor
  const ship = +cfg.ship || 0, pack = +cfg.pack || 0, payPct = +cfg.payPct || 0, payFix = +cfg.payFix || 0;
  const k: Record<string, { umsatz: number; umsatzMitEK: number; ek: number; var: number; mainOrders: number; mainOrderNet: number; mainOwnNet: number }> = {};
  const ensure = (n: string) => (k[n] ??= { umsatz: 0, umsatzMitEK: 0, ek: 0, var: 0, mainOrders: 0, mainOrderNet: 0, mainOwnNet: 0 });
  let shop28 = 0, shopVar = 0, shopEK = 0, shopMitEK = 0;
  let net14 = 0, netPrev14 = 0;
  for (const o of ordersRes.orders) {
    const lines = (o.lines ?? []).filter((l: any) => l.net > 0);
    const onet = lines.reduce((a: number, l: any) => a + l.net, 0);
    if (onet <= 0) continue;
    const varCost = ship + pack + payFix + payPct * onet * RULES.vat;
    const byCat: Record<string, number> = {};
    for (const l of lines) {
      const kn = katOfProductId(l.productId) ?? OHNE;
      if (kn === OHNE) { const e = (ohne[l.productId || l.title] ??= { titel: l.title || "Ohne Produktbezug (z. B. Gutscheine)", umsatz: 0 }); e.umsatz += l.net; }
      const c = ensure(kn);
      c.umsatz += l.net; c.var += varCost * (l.net / onet);
      byCat[kn] = (byCat[kn] ?? 0) + l.net;
      if (l.unitCost != null) { c.umsatzMitEK += l.net; c.ek += l.unitCost * l.quantity; }
    }
    const main = Object.entries(byCat).sort((a, b) => b[1] - a[1])[0];
    const m = ensure(main[0]); m.mainOrders++; m.mainOrderNet += onet; m.mainOwnNet += main[1];
    shop28 += onet; shopVar += varCost;
    if (o.day >= since) net14 += onet; else netPrev14 += onet;
    for (const l of lines) if (l.unitCost != null) { shopEK += l.unitCost * l.quantity; shopMitEK += l.net; }
  }
  const ohneListe = Object.values(ohne).sort((a, b) => b.umsatz - a.umsatz);
  const ohneSumme = ohneListe.reduce((a, x) => a + x.umsatz, 0);
  if (ohneSumme > 0) hinweise.push(`${Math.round(ohneSumme).toLocaleString("de-DE")} € Umsatz (${(ohneSumme / (shop28 || 1) * 100).toFixed(1).replace(".", ",")} %) gehören zu Produkten ohne Sevio-Kategorie – siehe Liste unten.`);

  const shopDB = shopMitEK > 0 ? 1 - shopEK / shopMitEK - shopVar / shop28 : null;
  const kat: Record<string, Kat> = {};
  for (const [name, c] of Object.entries(k)) {
    if (c.umsatz < 0.005 * shop28) continue; // Kleinstkategorien (<0,5 % Umsatz) nicht eigenständig steuern
    const wq = c.umsatzMitEK > 0 ? c.ek / c.umsatzMitEK : (shopMitEK > 0 ? shopEK / shopMitEK : 0.35);
    const db = 1 - wq - c.var / c.umsatz;
    const faktor = c.mainOwnNet > 0 ? c.mainOrderNet / c.mainOwnNet : 1;
    kat[name] = { name, umsatz: r2(c.umsatz), db: r4(db), faktor: r4(faktor), erlaubt: 0, gewinnschwelle: r4(db * faktor), spend14: 0, umsatzMeta14: 0, quote14: null, ampel: null, kampagnen: 0 };
  }
  // Normierung: umsatzgewichteter Schnitt der erlaubten Quoten = 25 %
  const list = Object.values(kat);
  const totU = list.reduce((a, x) => a + x.umsatz, 0);
  const avgRaw = list.reduce((a, x) => a + x.umsatz * Math.max(0, x.db * x.faktor), 0) / (totU || 1);
  for (const x of list) {
    x.erlaubt = r4(avgRaw > 0 ? RULES.shopQuote * Math.max(0, x.db * x.faktor) / avgRaw : RULES.shopQuote);
    if (x.erlaubt > x.gewinnschwelle) hinweise.push(`${x.name}: erlaubte Quote liegt über der Gewinnschwelle – auf Gewinnschwelle begrenzt.`);
    x.erlaubt = Math.min(x.erlaubt, x.gewinnschwelle);
  }
  const allg: Kat = { name: ALLGEMEIN, umsatz: r2(shop28), db: r4(shopDB ?? 0), faktor: 1, erlaubt: RULES.shopQuote, gewinnschwelle: r4(shopDB ?? 0), spend14: 0, umsatzMeta14: 0, quote14: null, ampel: null, kampagnen: 0 };
  kat[ALLGEMEIN] = allg;

  // ---- 2) Anzeigen → Kategorie über den Link
  lookupFehler = [];
  const map: Record<string, string> = JSON.parse((await env.KV.get(KV_LINKMAP)) ?? "{}");
  const adIds = [...new Set(((ins.levels.ad?.rows ?? []) as any[]).filter((a) => a.spend > 0 && a.ad_id).map((a) => a.ad_id as string))];
  const adLink = await fetchAdLinks(env, adIds);
  const adCat: Record<string, string> = {};
  for (const [id, link] of Object.entries(adLink)) {
    const c = await categoryOfLink(env, link, map);
    adCat[id] = kat[c] ? c : ALLGEMEIN; // Kategorie ohne nennenswerten Umsatz → Allgemein
  }
  await env.KV.put(KV_LINKMAP, JSON.stringify(map), { expirationTtl: 7 * 86400 });

  // ---- 3) Kampagnen bewerten
  const campRows: any[] = ins.levels.campaign?.rows ?? [];
  const adRows: any[] = ins.levels.ad?.rows ?? [];
  const adsetRows: any[] = ins.levels.adset?.rows ?? [];
  const lastChange: Record<string, string> = {};
  for (const ch of acts?.changes ?? []) if (!lastChange[ch.campaign_id] || ch.changed_at > lastChange[ch.campaign_id]) lastChange[ch.campaign_id] = ch.changed_at;
  const halten: Record<string, string> = JSON.parse((await env.KV.get(KV_HALTEN)) ?? "{}");
  const neuHalten: Record<string, string> = {};

  // Notbremse
  const metaSpend = ins.levels.campaign?.totals?.spend ?? 0;
  const metaPrev = ins.levels.campaign?.totals?.previous?.spend ?? 0;
  const dSpend = metaSpend - metaPrev, dUmsatz = net14 - netPrev14;
  const aktionAktiv = !!(aktion?.von && aktion?.bis && aktion.von <= today && today <= aktion.bis);
  let notbremse = false;
  if (!aktionAktiv && dSpend > 0) notbremse = dUmsatz <= 0 || dSpend / dUmsatz > RULES.notbremseCent;
  const istAnpassungstag = RULES.anpassungstage.includes(weekdayBerlin(today));

  const kampagnen = [];
  let spendAllg = 0, spendGesamt = 0;
  for (const c of campRows) {
    if (!c.in_current || c.spend <= 0) continue;
    const ads = adRows.filter((a) => a.campaign_id === c.campaign_id && a.spend > 0);
    const catSpend: Record<string, number> = {};
    for (const a of ads) { const cat = adCat[a.ad_id] ?? ALLGEMEIN; catSpend[cat] = (catSpend[cat] ?? 0) + a.spend; }
    if (!ads.length) catSpend[ALLGEMEIN] = c.spend;
    const sum = Object.values(catSpend).reduce((a, b) => a + b, 0) || 1;
    const erlaubt = Object.entries(catSpend).reduce((a, [n, s]) => a + (kat[n]?.erlaubt ?? RULES.shopQuote) * s / sum, 0);
    const schwelle = Object.entries(catSpend).reduce((a, [n, s]) => a + (kat[n]?.gewinnschwelle ?? allg.gewinnschwelle) * s / sum, 0);
    const hauptKat = Object.entries(catSpend).sort((a, b) => b[1] - a[1])[0][0];
    for (const [n, s] of Object.entries(catSpend)) {
      const share = s / sum;
      kat[n].spend14 += c.spend * share;
      kat[n].umsatzMeta14 += (c.purchase_value / RULES.vat) * RULES.metaFaktor * share;
    }
    kat[hauptKat].kampagnen++;
    spendGesamt += c.spend; spendAllg += c.spend * ((catSpend[ALLGEMEIN] ?? 0) / sum);

    const umsatz = (c.purchase_value / RULES.vat) * RULES.metaFaktor;
    const quote = umsatz > 0 ? c.spend / umsatz : null;
    const alter = c.created_time ? Math.floor((now - Date.parse(c.created_time)) / 86400000) : null;
    let status: "Hoch" | "Halten" | "Runter" | "Lernen";
    let grund: string;
    if (alter != null && alter < RULES.minAlterTage) { status = "Lernen"; grund = `erst ${alter} Tage alt`; }
    else if (c.purchases >= RULES.minKaeufeHoch) {
      if (quote != null && quote < erlaubt) { status = "Hoch"; grund = `Quote ${pct(quote)} unter erlaubt ${pct(erlaubt)}`; }
      else if (quote != null && quote <= schwelle) { status = "Halten"; grund = `Quote ${pct(quote)} zwischen erlaubt ${pct(erlaubt)} und Gewinnschwelle ${pct(schwelle)}`; }
      else { status = "Runter"; grund = `Quote ${quote == null ? "–" : pct(quote)} über Gewinnschwelle ${pct(schwelle)}`; }
    } else if (c.spend >= RULES.runterAbSpend && c.purchases < RULES.runterUnterKaeufe) {
      status = "Runter"; grund = `${eur(c.spend)} Spend bei nur ${c.purchases} Käufen`;
    } else { status = "Lernen"; grund = `${c.purchases} Käufe in 14 Tagen (ab ${RULES.minKaeufeHoch} wird bewertet)`; }

    let haltenSeit: string | null = null, haltenTage = 0;
    if (status === "Halten") {
      haltenSeit = halten[c.campaign_id] ?? today; neuHalten[c.campaign_id] = haltenSeit;
      haltenTage = Math.round((Date.parse(today) - Date.parse(haltenSeit)) / 86400000);
      if (haltenTage >= RULES.haltenMaxTage) { status = "Runter"; grund += ` · seit ${haltenTage} Tagen in Warnung`; }
    }
    if (status === "Hoch" && notbremse) { status = "Halten"; grund += " · Notbremse aktiv: keine Erhöhungen"; }

    const budget = c.daily_budget ?? sumAdsetBudget(adsetRows, c.campaign_id);
    const changed = lastChange[c.campaign_id] ?? null;
    const gesperrtBis = changed ? shift(changed.slice(0, 10), RULES.sperreTage) : null;
    const gesperrt = !!(gesperrtBis && gesperrtBis > today);
    const schritt = status === "Hoch" ? RULES.schritt : status === "Runter" ? -RULES.schritt : 0;
    kampagnen.push({
      id: c.campaign_id, name: c.campaign_name, status, grund, kategorie: hauptKat,
      kategorien: Object.fromEntries(Object.entries(catSpend).map(([n, s]) => [n, r4(s / sum)])),
      spend: r2(c.spend), kaeufe: c.purchases, umsatzMeta: r2(umsatz), quote: quote == null ? null : r4(quote),
      erlaubt: r4(erlaubt), gewinnschwelle: r4(schwelle), alterTage: alter,
      budgetTag: budget, budgetNeu: budget && schritt ? Math.round(budget * (1 + schritt)) : null,
      haltenTage: status === "Halten" ? haltenTage : null,
      letzteAenderung: changed, gesperrtBis: gesperrt ? gesperrtBis : null,
      jetztUmsetzen: schritt !== 0 && !gesperrt && istAnpassungstag,
    });
  }
  const order = { Runter: 0, Hoch: 1, Halten: 2, Lernen: 3 } as const;
  kampagnen.sort((a, b) => order[a.status] - order[b.status] || b.spend - a.spend);
  await env.KV.put(KV_HALTEN, JSON.stringify(neuHalten));

  for (const x of Object.values(kat)) {
    x.spend14 = r2(x.spend14); x.umsatzMeta14 = r2(x.umsatzMeta14);
    x.quote14 = x.umsatzMeta14 > 0 ? r4(x.spend14 / x.umsatzMeta14) : null;
    x.ampel = x.quote14 == null ? null : x.quote14 <= x.erlaubt ? "gruen" : x.quote14 <= x.erlaubt * 1.1 ? "gelb" : "rot";
  }

  return {
    generatedAt: new Date(now).toISOString(), heute: today, zeitraum: { since, until }, zeitraumKategorien: { since: since28, until },
    regeln: RULES, metaFaktorIstAnnahme: true,
    shop: {
      metaSpend14: r2(metaSpend), metaSpendVor14: r2(metaPrev), umsatz14: r2(net14), umsatzVor14: r2(netPrev14),
      zusatzCentJeEuro: dUmsatz > 0 ? r4(dSpend / dUmsatz) : null, notbremse, aktion: aktionAktiv ? aktion : null,
      anteilAllgemein: spendGesamt > 0 ? r4(spendAllg / spendGesamt) : null, db: shopDB == null ? null : r4(shopDB),
      istAnpassungstag, naechsterAnpassungstag: nextAdjust(today),
    },
    kategorien: Object.values(kat).sort((a, b) => (a.name === ALLGEMEIN ? 1 : 0) - (b.name === ALLGEMEIN ? 1 : 0) || b.umsatz - a.umsatz),
    kampagnen,
    ohneSevio: ohneListe.slice(0, 30).map((x) => ({ titel: x.titel, umsatz: r2(x.umsatz) })),
    sevioStand: SEV._stand,
    toepfe: TOEPFE,
    anzeigen: adIds.map((id) => ({ id, link: adLink[id] ?? null, kategorie: adCat[id] ?? ALLGEMEIN, spend: r2((ins.levels.ad?.rows ?? []).find((a: any) => a.ad_id === id)?.spend ?? 0) })).sort((a, b) => b.spend - a.spend),
    linkFehler,
    lookupFehler: lookupFehler.slice(0, 20),
    hinweise,
    offen: [
      "Nur Meta – Google, Affiliate, Pinterest, TikTok folgen.",
      "Lernphase neuer Produkte (4 Wochen, bis 40 %) noch nicht automatisch erkannt.",
      "Katalog-Anzeigen laufen über ihren Link (meist Allgemein), nicht über das Produktset.",
      "Plan/Ist-Ampel aus dem Sevio-Forecast folgt mit der Kategorie-Karte.",
      "Sevio-Kategorien als Stand vom " + SEV._stand + " hinterlegt – automatische Aktualisierung aus Sevio folgt.",
    ],
  };
}

function sumAdsetBudget(rows: any[], campaignId: string): number | null {
  const b = rows.filter((r) => r.campaign_id === campaignId && r.in_current).reduce((a, r) => a + (r.daily_budget ?? 0), 0);
  return b > 0 ? b : null;
}
function nextAdjust(today: string): string {
  for (let i = 1; i <= 7; i++) { const d = shift(today, i); if (RULES.anpassungstage.includes(weekdayBerlin(d))) return d; }
  return today;
}
const pct = (x: number) => (x * 100).toFixed(1).replace(".", ",") + " %";
const eur = (x: number) => Math.round(x).toLocaleString("de-DE") + " €";

/** Vorladen der Bestelltage ohne Meta (für den ersten Aufbau des Caches). */
export async function fillOrders(env: Env, now = Date.now()): Promise<{ missingDays: string[] }> {
  const today = berlinToday(now);
  const until = shift(today, -1);
  const r = await loadProductOrders(env, shift(until, -27), until, today, 6);
  return { missingDays: r.missingDays };
}

// ---------------------------------------------------------------- Route
export async function readSteuerung(env: Env): Promise<string | null> {
  return env.KV.get(KV_RESULT);
}
export async function storeSteuerung(env: Env, get: Fetcher, now = Date.now()): Promise<any> {
  const result = await computeSteuerung(env, get, now);
  await env.KV.put(KV_RESULT, JSON.stringify(result));
  return result;
}
