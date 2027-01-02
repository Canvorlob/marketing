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
import { adFormat } from "./meta-catalog.ts";
import { buildHebel } from "./hebel.ts";
import { GRAPH_VERSION } from "./meta-insights.ts";
import SEVIO from "./sevio-kategorien.json";
import TOPF_MARMOR from "./topf-marmor.json";
import TYP_KAT from "./shopify-typ-kategorie.json";
import PLAN from "./prelaunch-plan.json";
import LUECKEN from "./luecken-plan.json";
import CS_AUFGABEN from "./comingsoon-aufgaben.json";
import PNL from "./pnl-plan.json";
const KV_LUECKE_DONE = "steu:luecke:done:v1";
const VJ_DEZ: Record<string, number> = {"01":49256.84,"02":13911.45,"03":14615.5,"04":14406.74,"05":16609.2,"06":16594.89,"07":25604.74,"08":19282.43,"09":38377.72,"10":26662.48,"11":22771.0,"12":22534.23,"13":28527.93,"14":35859.61,"15":26590.03,"16":30270.46,"17":24249.17,"18":19899.91,"19":12858.12,"20":15258.84,"21":17581.78,"22":10285.8,"23":11195.45,"24":14735.68,"25":25364.81,"26":24008.16,"27":19621.42,"28":21835.18,"29":23081.65,"30":22203.74,"31":15038.81}; // Dezember 2025 je Tag: Umsatz netto + Versand − Retouren aus Shopify (die „Wahrheit“, Can 11.12.2026)
import { shopifyQlAll, type ShopifyEnv } from "./shopify.ts";
import { googleConfigured, loadGoogle } from "./google-ads.ts";

/** Einzige Quelle für Kategorien: Sevio (Produkt → Kategorie). Stand siehe sevio-kategorien.json. */
const SEV_SNAPSHOT = SEVIO as unknown as { _stand: string; handle: Record<string, string>; productId: Record<string, string> };
/** Aktive Kategorie-Quelle: live aus Sevio (marketing-export), sonst hinterlegter Stand. */
let SEV: { _stand: string; handle: Record<string, string>; productId: Record<string, string>; live: boolean } = { ...SEV_SNAPSHOT, live: false };
const KV_SEVIO = "steu:sevio:v1";

interface SevioExport { generatedAt: string; kategorien: { handle: string | null; productId: string | null; kategorie: string }[]; forecast: { jahr: number; monat: number; kategorie: string; bestand: number; neu: number; ist: number }[] }

/** Holt Kategorien + Forecast aus Sevio (nachts). Ohne Schlüssel oder bei Fehler bleibt der letzte Stand. */
export async function refreshSevio(env: Env): Promise<{ ok: boolean; info: string }> {
  const key = String(env.SEVIO_EXPORT_KEY ?? "");
  if (!key) return { ok: false, info: "SEVIO_EXPORT_KEY fehlt" };
  try {
    // Aufgaben-IDs aus dem Prelaunch-Plan: Sevio liefert dazu den Status (Feld "aufgaben"), sobald die Schnittstelle es kann
    const ids = [...new Set([
      ...((PLAN as any).familien ?? []).flatMap((f: any) => (f.termine ?? []).map((t: any) => t.aufgabe_id).filter(Boolean)),
      ...((LUECKEN as any).massnahmen ?? []).map((m: any) => m.aufgabe_id).filter(Boolean),
      ...Object.values(CS_AUFGABEN as any).flatMap((f: any) => (f && typeof f === "object" ? Object.values(f) : []).map((k: any) => k?.aufgabe_id)).filter(Boolean),
    ])].slice(0, 200);
    const q = ids.length ? `?aufgaben=${encodeURIComponent(ids.join(","))}` : "";
    const r = await fetch("https://mngtkgllcmhfvtjzvyea.supabase.co/functions/v1/marketing-export" + q, { headers: { "x-export-key": key } });
    if (!r.ok) return { ok: false, info: `Sevio HTTP ${r.status}` };
    const j = (await r.json()) as SevioExport;
    if (!Array.isArray(j?.kategorien) || j.kategorien.length < 50) return { ok: false, info: "Sevio-Antwort unvollständig" };
    await env.KV.put(KV_SEVIO, JSON.stringify(j), { expirationTtl: 14 * 86400 });
    // Lücken-Plan: Datum merken, an dem eine Maßnahme zum ersten Mal als erledigt gemeldet wurde (für Vorher/Nachher)
    try {
      const done: Record<string, string> = JSON.parse((await env.KV.get(KV_LUECKE_DONE)) ?? "{}");
      const heute = berlinToday(Date.now());
      let neu = false;
      for (const m of (LUECKEN as any).massnahmen ?? []) {
        const st = (j as any).aufgaben?.[m.aufgabe_id]?.status;
        if (st === "done" && !done[m.aufgabe_id]) { done[m.aufgabe_id] = heute; neu = true; }
      }
      if (neu) await env.KV.put(KV_LUECKE_DONE, JSON.stringify(done));
    } catch { /* nicht kritisch */ }
    return { ok: true, info: `${j.kategorien.length} Produkte, ${j.forecast.length} Forecast-Zeilen` };
  } catch (e) { return { ok: false, info: String((e as Error)?.message ?? e).slice(0, 120) }; }
}

const HANDLE_PID: Record<string, string> = {};
// ------------------------------------------------- Kollektions-Topf Marmor
const MARMOR_CFG = TOPF_MARMOR as unknown as { name: string; kollektionen: string[]; handleEnthaelt: string; forecast: Record<string, Record<string, number>> };
export const MARMOR = MARMOR_CFG.name;
const KV_MARMOR = "steu:marmor:v1";
/** Produkte der Shop-Kollektion(en) Marmor – aus dem Storefront, 6 h zwischengespeichert. */
async function marmorProdukte(env: Env): Promise<{ handles: string[]; ids: string[] }> {
  const c = await env.KV.get(KV_MARMOR);
  if (c) return JSON.parse(c);
  const handles: string[] = [], ids: string[] = [];
  for (const k of MARMOR_CFG.kollektionen) {
    try {
      const r = await fetch(`${SHOP}/collections/${k}/products.json?limit=250`, { headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; 7oclock-steuerung/1.0)" } });
      if (!r.ok) continue;
      const j: any = await r.json();
      for (const p of j?.products ?? []) { if (p?.handle) handles.push(String(p.handle).toLowerCase()); if (p?.id) ids.push(String(p.id)); }
    } catch { /* Kollektion noch nicht da */ }
  }
  const out = { handles: [...new Set(handles)], ids: [...new Set(ids)] };
  await env.KV.put(KV_MARMOR, JSON.stringify(out), { expirationTtl: 6 * 3600 });
  return out;
}
/** Gentis Marmor-Forecast aus den Herkunftskategorien herausnehmen und als eigenen Topf führen. */
function marmorForecast(fc: SevioExport["forecast"]): SevioExport["forecast"] {
  const out = fc.map((f) => ({ ...f }));
  for (const [ym, perKat] of Object.entries(MARMOR_CFG.forecast)) {
    const jahr = Number(ym.slice(0, 4)), monat = Number(ym.slice(5, 7));
    let summe = 0;
    for (const [kat, wert] of Object.entries(perKat)) {
      if (!(wert > 0)) continue;
      summe += wert;
      let rest = wert;
      for (const f of out) if (f.jahr === jahr && f.monat === monat && f.kategorie === kat && rest > 0) {
        const n = Math.min(f.neu, rest); f.neu -= n; rest -= n;
        const b = Math.min(f.bestand, rest); f.bestand -= b; rest -= b;
      }
    }
    if (summe > 0) out.push({ jahr, monat, kategorie: MARMOR, bestand: 0, neu: summe, ist: 0 });
  }
  return out;
}
async function useSevio(env: Env): Promise<SevioExport | null> {
  const raw = await env.KV.get(KV_SEVIO);
  if (!raw) { SEV = { ...SEV_SNAPSHOT, live: false }; return null; }
  const j = JSON.parse(raw) as SevioExport;
  const handle: Record<string, string> = {}, productId: Record<string, string> = {};
  for (const k of j.kategorien) {
    if (k.handle) handle[k.handle.toLowerCase()] = k.kategorie;
    if (k.productId) productId[String(k.productId).replace(/\D/g, "")] = k.kategorie;
    if (k.handle && k.productId) HANDLE_PID[k.handle.toLowerCase()] = String(k.productId).replace(/\D/g, "");
  }
  // Kollektions-Topf Marmor (Can, 16.12.2026): Produkte der Shop-Kollektion Marmor zählen zu „Marmor"
  const mm = await marmorProdukte(env);
  for (const h of mm.handles) handle[h] = MARMOR;
  for (const id of mm.ids) productId[id] = MARMOR;
  for (const h of Object.keys(handle)) if (h.includes(MARMOR_CFG.handleEnthaelt)) { handle[h] = MARMOR; const pid = HANDLE_PID[h]; if (pid) productId[pid] = MARMOR; }
  SEV = { _stand: j.generatedAt.slice(0, 10), handle, productId, live: true };
  return { ...j, forecast: marmorForecast(j.forecast) };
}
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
/** Shopify-Typ je Produkt-ID (aus Bestellungen/Storefront gesammelt) – nur für die Ersatz-Zuordnung. */
const TYP_BY_ID = new Map<string, string>();
const TYPMAP = TYP_KAT as unknown as Record<string, string>;
let ersatzGenutzt = 0;
const katOfTyp = (typ: string | null | undefined): string | null => (typ && TYPMAP[typ.trim()] ? topf(TYPMAP[typ.trim()]) : null);
/** Sevio zuerst; fehlt das Produkt dort, Shopify-Typ → Sevio-Kategorie (Ersatz). */
const katOfProductId = (id: string | null | undefined, typ?: string | null): string | null => {
  const pid = id ? String(id).replace(/\D/g, "") : "";
  const sev = topf(pid ? SEV.productId[pid] : null);
  if (sev) return sev;
  const k = katOfTyp(typ ?? (pid ? TYP_BY_ID.get(pid) : null));
  if (k) ersatzGenutzt++;
  return k;
};

export const STEUERUNG_PATH = "/steuerung.json";
const KV_RESULT = "steu:v34:result"; // Version hochzählen = Neuberechnung nach Code-Änderung
const KV_LINKMAP = "steu:v8:linkmap";
const KV_HALTEN = "steu:v1:halten";
const SHOP = "https://7oclock.de";

// ---- Regelwerk-Parameter (Änderungen nur mit Freigabe von Can) ----
export const RULES = {
  shopQuote: 0.25,          // Marketingquote Shop
  metaFaktor: 1, // seit 07.12.2026 Werbeanzeigenmanager-Zählweise (Klick + Ansicht) – Faktor 1,3 entfällt bis zum Lift-Test          // Annahme bis Lift-Test Januar 2027
  googleFaktor: 1.0,        // Annahme: Google-Umsatz wie gemeldet (eigene Zuordnung von Google)
  // Markensuche bleibt außen vor (Regelwerk 6). Nur echte Brand-SEARCH-Kampagnen; "Brand-Shopping" ist
  // laut Suchbegriffen zu ~90 % allgemeines Shopping und wird mitgesteuert (Can, 30.11.2026).
  googleMarkeRegex: /\|\s*Search\s*\|\s*Brand/i,
  vat: 1.19,                // Meta meldet Brutto-Bestellwert
  windowDays: 14,
  minKaeufeHoch: 10,
  /** ab so vielen Käufen im Monat wird eine Kampagne bewertet (vorher Startphase) */
  minKaeufeStart: 5,
  /** Ende großer Aktionen (bis der Sevio-Kalender sie liefert) und wie viele schwache Tage danach nicht mitzählen */
  aktionsEnden: ["2026-11-30"],
  nachlaufTage: 2,
  runterAbSpend: 300,
  minBudget: 30, // darunter wird nicht gekürzt, sondern ausgeschaltet (Can, 16.12.2026)
  runterUnterKaeufe: 5,
  minAlterTage: 7,
  haltenMaxTage: 7,
  schritt: 0.15,            // 15–20 %, wir schlagen 15 % vor
  sperreTage: 3, // Google
  sperreTageMeta: 2,
  wachstumMaxZusatzQuote: 0.4, // Kategorie über Plan + Shop unter 25 %: wachsen, solange der zusätzliche Euro unter 40 % Quote bleibt (Can, 07.12.2026)
  wachstumAbErreichung: 1.0,
  seitAenderungMinSpend: 40, // ab so viel Spend seit der letzten Budgetänderung wird geprüft, ob die Erhöhung funktioniert
  ohneKaufFaktor: 3, // Startphase: Runter, wenn 0 Käufe bei ≥ 3 × übliche Kosten pro Kauf (Kategorie/Plattform) // Meta: alle 2 Tage anpassen (Can, 07.12.2026)
  anpassungstage: [1, 3, 5], // Mo, Mi, Fr
  // Starke Phase vor Weihnachten (Can, 11.12.2026): 20-%-Schritte für Kampagnen, die auch seit der letzten Änderung gut laufen,
  // zusätzlicher Anpassungstag Sonntag 14.12.; danach zurück auf 15 %.
  // Budgetaufbau Weihnachten (Can, 14.12.2026): bis 18.12. jeden Werktag anpassen, 19.–24.12. keine Erhöhungen, 25.–31.12. zweite Welle
  versandschluss: "2026-12-20", // ab 20.12. kein garantierter Versand vor Weihnachten (Can); gemessen wird ab dem Tag danach
  phasen: [
    { von: "2026-12-11", bis: "2026-12-18", schrittHoch: 0.2, extraTage: ["2026-12-15", "2026-12-17"] },
    { von: "2026-12-19", bis: "2026-12-24", schrittHoch: 0.15, extraTage: [], keinHoch: true },
    { von: "2026-12-25", bis: "2026-12-31", schrittHoch: 0.2, extraTage: ["2026-12-26", "2026-12-27", "2026-12-29", "2026-12-31"] },
  ] as { von: string; bis: string; schrittHoch: number; extraTage: string[]; keinHoch?: boolean }[],
  // Tägliche Shop-Sicherung: kostet der zusätzliche Euro Umsatz (letzte 3 Tage gegen die Tage davor) mehr als 40 Cent Werbung, keine Erhöhungen
  shopZusatzMax: 0.4,
  notbremseCent: 0.25,
  // Bestand (Can, 11.12.2026): reicht der Bestand eines beworbenen Produkts nicht bis zum Saisonende (höchstens 14 Tage), kein „Hoch“ –
  // mehr Budget verkauft dieselbe Ware nur früher. Absatz = Schnitt der letzten 14 Tage.
  bestandKnappTage: 14,
  saisonEnden: ["2026-12-24"],
  planGruen: 0.95,          // Ampel Plan/Ist (Hochrechnung): grün ab 95 %
  planGelb: 0.80,           // gelb 80–95 %, rot darunter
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
  spendMeta14: number;
  spendGoogle14: number;
  umsatzMeta14: number;  // Kanal-Umsatz netto × Kanal-Faktor (Meta + Google)
  quote14: number | null;
  /** Stufe 1 (Cans Methode): Shop-Umsatz der Kategorie (14 T) gegen ihre gesamte Werbung inkl. Anteil „Allgemein“ nach Umsatzanteil */
  plattformen?: Record<string, { spend: number; umsatz: number; kaeufe: number }>; bestePlattform?: string | null; umsatzShop14?: number; spendAllgAnteil14?: number; spendGesamt14?: number; quoteShop14?: number | null; stufe1?: "mehr" | "wachsen" | "halten" | "weniger" | null; wachstum?: any;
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
  // Rabatt-Links (/discount/CODE?redirect=/products/…) → Ziel ist der redirect-Parameter
  const redirect = u.searchParams.get("redirect");
  if (/^\/discount\//i.test(u.pathname) && redirect) return handleFromLink("https://7oclock.de" + (redirect.startsWith("/") ? redirect : "/" + redirect));
  const dec = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };
  const parts = u.pathname.split("/").filter(Boolean).map((p) => dec(p).toLowerCase());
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
    // Partnerschafts-/Creator-Anzeigen aus bestehenden Instagram-Posts: Link steht direkt am Creative
    c.call_to_action?.value?.link, c.link_url, c.object_url, c.template_url,
  ];
  for (const l of cand) if (typeof l === "string" && /7oclock\.de/i.test(l)) return l;
  return cand.find((l) => typeof l === "string") ?? null;
}

let linkFehler: string | null = null;
const adFormats: Record<string, "video" | "image" | "carousel"> = {};
let lookupFehler: string[] = [];
const failedThisRun = new Set<string>();
/** Cloudflare erlaubt je Lauf nur wenige externe Abrufe. Links und Kategorien werden darum dauerhaft gemerkt und schrittweise ergänzt. */
const KV_ADLINK = "steu:adlink:v1";
const LINK_TTL = 30 * 86400;
let lookupBudget = Infinity;
type AdLinkCache = Record<string, { l: string | null; f?: "video" | "image" | "carousel"; t: number }>;

async function fetchAdLinks(env: Env, ids: string[], maxBatches = 2): Promise<Record<string, string | null>> {
  linkFehler = null;
  const cache: AdLinkCache = JSON.parse((await env.KV.get(KV_ADLINK)) ?? "{}");
  const out: Record<string, string | null> = {};
  for (const id of ids) if (cache[id]) { out[id] = cache[id].l; if (cache[id].f) adFormats[id] = cache[id].f!; }
  const missing = ids.filter((id) => !cache[id]);
  const token = String(env.META_TOKEN ?? "");
  const usage = new MetaUsage();
  const fields = "name,creative{object_type,video_id,call_to_action,link_url,object_url,template_url,object_story_spec{link_data{link,child_attachments{link}},video_data{call_to_action},template_data{link}},asset_feed_spec{link_urls,videos}}";
  let batches = 0;
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    if (batches++ >= maxBatches) { for (const id of batch) out[id] = null; continue; }
    const acc = String(env.META_ACCOUNT ?? "").replace(/^act_/, "");
    const params = new URLSearchParams({
      fields: "id," + fields, limit: "100",
      filtering: JSON.stringify([{ field: "id", operator: "IN", value: batch }]),
    });
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/act_${acc}/ads?${params.toString()}`;
    try {
      const res = await fetchGraphPage<{ data?: any[] }>(token, url, usage, 0);
      for (const id of batch) out[id] = null;
      for (const ad of res?.data ?? []) {
        const l = destinationOf(ad), f = adFormat(String(ad.name ?? ""), ad.creative);
        out[ad.id] = l; adFormats[ad.id] = f; cache[ad.id] = { l, f, t: Date.now() };
      }
    } catch (e) { linkFehler = String((e as Error)?.message ?? e).slice(0, 300); for (const id of batch) out[id] = null; }
  }
  await env.KV.put(KV_ADLINK, JSON.stringify(cache), { expirationTtl: LINK_TTL });
  return out;
}

/** Eigener Lauf: Ziel-Links aller Anzeigen mit Spend (14 Tage) holen und ihre Kategorie bestimmen. Mehrfach aufrufbar, ergänzt jeweils, was fehlt. */
export async function refreshAdLinks(env: Env): Promise<{ anzeigen: number; mitLink: number; neuAufgeloest: number; offen: number; fehler: string | null }> {
  const token = String(env.META_TOKEN ?? "");
  const acc = String(env.META_ACCOUNT ?? "").replace(/^act_/, "");
  const usage = new MetaUsage();
  const ids = new Set<string>();
  let url: string | null = `https://graph.facebook.com/${GRAPH_VERSION}/act_${acc}/insights?` + new URLSearchParams({ level: "ad", fields: "ad_id,spend", date_preset: "last_14d", limit: "500" }).toString();
  let pages = 0, fehler: string | null = null;
  while (url && pages++ < 4) {
    try {
      const res: any = await fetchGraphPage<any>(token, url, usage, 0);
      for (const r of res?.data ?? []) if (Number(r.spend) > 0 && r.ad_id) ids.add(String(r.ad_id));
      url = res?.paging?.next ?? null;
    } catch (e) { fehler = String((e as Error)?.message ?? e).slice(0, 200); break; }
  }
  const links = await fetchAdLinks(env, [...ids], 8);
  if (linkFehler) fehler = linkFehler;
  const map: Record<string, string> = JSON.parse((await env.KV.get(KV_LINKMAP)) ?? "{}");
  lookupFehler = []; failedThisRun.clear(); lookupBudget = 25;
  const vorher = Object.keys(map).length;
  for (const l of new Set(Object.values(links))) await categoryOfLink(env, l, map);
  lookupBudget = Infinity;
  await env.KV.put(KV_LINKMAP, JSON.stringify(map), { expirationTtl: LINK_TTL });
  const offen = [...new Set(Object.values(links))].filter((l) => { const h = handleFromLink(l); return (h.kind === "product" || h.kind === "collection") && !map[`${h.kind}:${h.handle}`]; }).length;
  return { anzeigen: ids.size, mitLink: Object.values(links).filter(Boolean).length, neuAufgeloest: Object.keys(map).length - vorher, offen, fehler };
}

// ------------------------------------------------- Link → Kategorie (Storefront)
async function categoryOfLink(env: Env, link: string | null, map: Record<string, string>): Promise<string> {
  const h = handleFromLink(link);
  if (h.kind === "home" || h.kind === "none" || h.kind === "extern") return ALLGEMEIN;
  const key = `${h.kind}:${h.handle}`;
  // Produkt-Links immer zuerst frisch über Sevio auflösen (Can, 02.01.2027): sonst bleibt eine alte Zuordnung hängen, wenn Sevio die Kategorie ändert
  if (h.kind === "product") { const direct = katOfHandle(h.handle!); if (direct) { map[key] = direct; return direct; } }
  if (map[key] && map[key] !== ALLGEMEIN) return map[key];
  if (map[key] === ALLGEMEIN && h.kind !== "product") return map[key];
  if (failedThisRun.has(key)) return ALLGEMEIN; // pro Lauf nur ein Versuch je Link
  if (lookupBudget <= 0) { failedThisRun.add(key); return ALLGEMEIN; }
  lookupBudget -= 2;
  let cat = ALLGEMEIN;
  let ok = false;
  const headers = { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; 7oclock-steuerung/1.0)" };
  try {
    if (h.kind === "product") {
      const direct = katOfHandle(h.handle);
      if (direct) { cat = direct; ok = true; }
      else {
        const r = await fetch(`${SHOP}/products/${h.handle}.js`, { headers });
        if (r.ok) { const p: any = await r.json(); ok = true; cat = katOfProductId(String(p?.id ?? ""), p?.type) ?? ALLGEMEIN; }
        else if (r.status === 404) {
          // Alter Produkt-Link? Shopify leitet per 301 auf den neuen Handle um → diesem folgen
          const rr = await fetch(`${SHOP}/products/${h.handle}`, { headers, redirect: "manual" });
          const loc = rr.headers.get("location");
          const neu = loc ? handleFromLink(new URL(loc, SHOP).toString()) : null;
          if (neu?.kind === "product" && neu.handle && neu.handle !== h.handle) {
            cat = katOfHandle(neu.handle) ?? ALLGEMEIN;
            if (cat === ALLGEMEIN) {
              const r2 = await fetch(`${SHOP}/products/${neu.handle}.js`, { headers });
              if (r2.ok) { const p2: any = await r2.json(); cat = katOfProductId(String(p2?.id ?? ""), p2?.type) ?? ALLGEMEIN; }
            }
          }
          ok = true;
        }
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
        for (const p of j?.products ?? []) { const g = katOfHandle(p?.handle) ?? katOfProductId(String(p?.id ?? ""), p?.product_type); if (g) types[g] = (types[g] ?? 0) + 1; }
        const total = Object.values(types).reduce((a, b) => a + b, 0);
        const top = Object.entries(types).sort((a, b) => b[1] - a[1])[0];
        if (top && total > 0 && top[1] / total >= RULES.allgemeinSchwelle) cat = top[0];
      } else if (r.status === 404) ok = true;
      else lookupFehler.push(`${key}: HTTP ${r.status}`);
    }
  } catch (e) { lookupFehler.push(`${key}: ${String((e as Error)?.message ?? e).slice(0, 80)}`); }
  if (ok) map[key] = cat; else failedThisRun.add(key); // Fehlschläge nicht dauerhaft merken
  return cat;
}


// ------------------------------------------------- Bestand: führt eine Anzeige auf ein ausverkauftes Produkt?
const KV_STOCK = "steu:stock:v1";
const KV_TITLES = "steu:titles:v1";
let TITLES: Record<string, string> = {};
const KV_REICH = "steu:reichweite:v2";
/** Bestand und Absatz pro Tag (letzte 14 Tage) je Produkttitel aus ShopifyQL, 2 Std. zwischengespeichert. */
async function reichweiteByTitle(env: Env, today: string): Promise<Record<string, { bestand: number; proTag: number; titel: string }>> {
  const c = await env.KV.get(KV_REICH);
  if (c) { const j = JSON.parse(c); if (Date.now() - j.at < 2 * 3600 * 1000) return j.d; }
  const y = shift(today, -1), since = shift(today, -14);
  const [stock, sold] = await Promise.all([
    shopifyQlAll(env as any, `FROM inventory SHOW ending_inventory_units WHERE inventory_is_tracked = true GROUP BY product_id, product_title SINCE ${y} UNTIL ${y}`),
    shopifyQlAll(env as any, `FROM sales SHOW net_items_sold GROUP BY product_id SINCE ${since} UNTIL ${y}`),
  ]);
  const d: Record<string, { bestand: number; proTag: number; titel: string }> = {};
  for (const r of stock) { const t = String(r.product_id ?? ""); if (t) (d[t] ??= { bestand: 0, proTag: 0, titel: String(r.product_title ?? "") }).bestand += Number(r.ending_inventory_units) || 0; }
  for (const r of sold) { const t = String(r.product_id ?? ""); if (t && d[t]) d[t].proTag += (Number(r.net_items_sold) || 0) / 14; }
  await env.KV.put(KV_REICH, JSON.stringify({ at: Date.now(), d }), { expirationTtl: 86400 });
  return d;
}
async function soldOutHandles(env: Env, handles: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const uniq = [...new Set(handles)].filter(Boolean);
  if (!uniq.length) return out;
  const cache: { at: number; avail: Record<string, boolean> } = JSON.parse((await env.KV.get(KV_STOCK)) ?? '{"at":0,"avail":{}}');
  const fresh = Date.now() - cache.at < 2 * 3600 * 1000;
  const todo = fresh ? uniq.filter((h) => !(h in cache.avail)) : uniq;
  if (todo.length) {
    // Öffentliche Produktseite (.js) liefert "available" – der Admin-Schlüssel darf keine Produkte lesen
    const avail = fresh ? { ...cache.avail } : {} as Record<string, boolean>;
    await Promise.all(todo.slice(0, 60).map(async (h) => {
      try {
        const r = await fetch(`${SHOP}/products/${encodeURIComponent(h)}.js`, { headers: { accept: "application/json" } });
        if (r.status === 404) { avail[h] = false; return; }
        if (!r.ok) return;
        const j: any = await r.json();
        avail[h] = !!j?.available;
        if (j?.title) TITLES[h] = String(j.title);
      } catch { /* Bestand ist ein Hinweis, kein Muss */ }
    }));
    await env.KV.put(KV_STOCK, JSON.stringify({ at: fresh ? cache.at : Date.now(), avail }), { expirationTtl: 86400 });
    for (const h of uniq) if (avail[h] === false) out.add(h);
    return out;
  }
  for (const h of uniq) if (cache.avail[h] === false) out.add(h);
  return out;
}

// ------------------------------------------------- Bestellungen je Produkt (Shopify)
interface PLine { productId: string; title: string; net: number; quantity: number; unitCost: number | null; typ?: string }
export interface POrderPublic { id: string; name: string; day: string; lines: PLine[] }
interface POrder { id: string; name?: string; day: string; lines: PLine[] }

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

const dayKey = (day: string) => `steu:od:v3:${day}`;

async function loadProductDay(env: Env, day: string, today: string): Promise<POrder[]> {
  const key = dayKey(day);
  const rows = await shopifyQlAll(env as unknown as ShopifyEnv,
    `FROM sales SHOW net_sales, net_items_sold, cost_of_goods_sold GROUP BY order_id, order_name, product_id, product_title, product_type SINCE ${day} UNTIL ${day}`);
  const map = new Map<string, POrder>();
  for (const r of rows as any[]) {
    const id = String(r.order_id ?? "").replace(/\D/g, "");
    if (!id) continue;
    const o = map.get(id) ?? { id, name: String(r.order_name ?? "").replace(/^#/, ""), day, lines: [] };
    const qty = Number(r.net_items_sold) || 0, cogs = Number(r.cost_of_goods_sold) || 0;
    o.lines.push({ productId: String(r.product_id ?? "").replace(/\D/g, ""), title: String(r.product_title ?? ""), net: Number(r.net_sales) || 0, quantity: qty, unitCost: cogs > 0 && qty > 0 ? cogs / qty : null, typ: r.product_type ? String(r.product_type) : undefined });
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
  // Cans Regel (07.12.2026): bewertet wird der laufende Monat (1. bis gestern), nicht rollierende 14 Tage
  // Nach einer großen Aktion sind die ersten Tage erfahrungsgemäß schwach (Can, 07.12.2026: wie im Vorjahr) – die zählen nicht mit
  let since = until.slice(0, 8) + "01";
  for (const ende of RULES.aktionsEnden) { const ab = shift(ende, RULES.nachlaufTage + 1); if (ab > since && ab <= shift(until, -2)) since = ab; }
  // Monatsanfang (Can, 02.01.2027): unter 7 Tagen im Monat reichen die Daten nicht – dann die letzten 14 Tage bewerten
  if (Math.round((Date.parse(until) - Date.parse(since)) / 86400000) + 1 < 7) since = shift(until, -13);
  const tageFenster = Math.round((Date.parse(until) - Date.parse(since)) / 86400000) + 1;
  const since28 = shift(until, -27);
  const hinweise: string[] = [];

  const ins = await get(`/meta/insights.json?since=${since}&until=${until}&level=all`);
  // 48 h und 7 Tage zuerst abrufen (vor den übrigen Meta-Abfragen), damit sie bei der Abfragegrenze nicht als Erste fehlen
  type Z = { spend: number; umsatz: number; kaeufe: number };
  const z48: Record<string, Z> = {}, z7: Record<string, Z> = {};
  const since48 = shift(until, -1), since7 = shift(until, -6);
  for (const [von, ziel] of [[since48, z48], [since7, z7]] as const) {
    try {
      const r = await get(`/meta/insights.json?since=${von}&until=${until}&level=all`);
      if (!r?.levels) { hinweise.push(`Meta ${von === since48 ? "48 Stunden" : "7 Tage"} nicht abrufbar (${String(r?.error ?? "keine Daten").slice(0, 60)}) – Bewertung über den Monatszeitraum.`); continue; }
      for (const row of (r.levels.campaign?.rows ?? []) as any[]) ziel[row.campaign_id] = { spend: Number(row.spend) || 0, umsatz: ((Number(row.purchase_value) || 0) / RULES.vat) * RULES.metaFaktor, kaeufe: Number(row.purchases) || 0 };
      for (const row of (r.levels.adset?.rows ?? []) as any[]) ziel["as:" + row.adset_id] = { spend: Number(row.spend) || 0, umsatz: ((Number(row.purchase_value) || 0) / RULES.vat) * RULES.metaFaktor, kaeufe: Number(row.purchases) || 0 };
    } catch (e) { hinweise.push("Meta 48 h/7 T: " + String((e as Error).message).slice(0, 80)); }
  }
  const acts = await get(`/meta/activities.json?fresh=1`).catch(() => null); // frisch: Budgetänderungen von heute sofort sehen (3-Tage-Sperre)
  const cfg = await get(`/config.json`).catch(() => ({}));
  const aktion = await get(`/aktion.json`).catch(() => ({}));
  const sevio = await useSevio(env);
  if (!sevio) hinweise.push("Sevio-Live-Abruf noch nicht eingerichtet – Kategorien vom hinterlegten Stand " + SEV._stand + ", Plan/Ist folgt.");
  const ordersRes = await loadProductOrders(env, since28, until, today, 2);
  ersatzGenutzt = 0;
  for (const o of ordersRes.orders as POrder[]) for (const l of o.lines) if (l.productId && l.typ) TYP_BY_ID.set(l.productId, l.typ);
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
  const kat14: Record<string, number> = {};
  const katTag: Record<string, Record<string, number>> = {};
  for (const o of ordersRes.orders) {
    const lines = (o.lines ?? []).filter((l: any) => l.net > 0);
    const onet = lines.reduce((a: number, l: any) => a + l.net, 0);
    if (onet <= 0) continue;
    const varCost = ship + pack + payFix + payPct * onet * RULES.vat;
    const byCat: Record<string, number> = {};
    for (const l of lines) {
      const kn = katOfProductId(l.productId, l.typ) ?? OHNE;
      if (kn === OHNE) { const e = (ohne[l.productId || l.title] ??= { titel: l.title || "Ohne Produktbezug (z. B. Gutscheine)", umsatz: 0 }); e.umsatz += l.net; }
      const c = ensure(kn);
      c.umsatz += l.net; c.var += varCost * (l.net / onet);
      byCat[kn] = (byCat[kn] ?? 0) + l.net;
      if (l.unitCost != null) { c.umsatzMitEK += l.net; c.ek += l.unitCost * l.quantity; }
    }
    const main = Object.entries(byCat).sort((a, b) => b[1] - a[1])[0];
    const m = ensure(main[0]); m.mainOrders++; m.mainOrderNet += onet; m.mainOwnNet += main[1];
    shop28 += onet; shopVar += varCost;
    for (const [kn, v] of Object.entries(byCat)) { const t = (katTag[kn] ??= {}); t[o.day] = r2((t[o.day] ?? 0) + v); }
    if (o.day >= since) { net14 += onet; for (const [kn, v] of Object.entries(byCat)) kat14[kn] = (kat14[kn] ?? 0) + v; } else netPrev14 += onet;
    for (const l of lines) if (l.unitCost != null) { shopEK += l.unitCost * l.quantity; shopMitEK += l.net; }
  }
  const ohneListe = Object.values(ohne).sort((a, b) => b.umsatz - a.umsatz);
  const ohneSumme = ohneListe.reduce((a, x) => a + x.umsatz, 0);
  if (ohneSumme > 0) hinweise.push(`${Math.round(ohneSumme).toLocaleString("de-DE")} € Umsatz (${(ohneSumme / (shop28 || 1) * 100).toFixed(1).replace(".", ",")} %) gehören zu Produkten ohne Sevio-Kategorie – siehe Liste unten.`);

  const shopDB = shopMitEK > 0 ? 1 - shopEK / shopMitEK - shopVar / shop28 : null;
  // Plan früh laden (Can, 02.01.2027): Kategorien mit eigenem Plan (≥ 0,5 % vom Monatsplan) werden auch ohne Umsatz eigenständig geführt
  const planData = sevio ? await planIst(env, sevio, today).catch(() => null) : null;
  const planGes = planData ? (planData.kategorien as any[]).reduce((a: number, r: any) => a + (r.plan || 0), 0) : 0;
  const mitPlan = new Set<string>(planData ? (planData.kategorien as any[]).filter((r: any) => planGes > 0 && r.plan >= 0.005 * planGes).map((r: any) => r.kategorie) : []);
  const kat: Record<string, Kat> = {};
  for (const [name, c] of Object.entries(k)) {
    if (c.umsatz < 0.005 * shop28 && !mitPlan.has(name)) continue; // Kleinstkategorien ohne eigenen Plan nicht eigenständig steuern
    if (name === OHNE) continue;             // keine echte Kategorie → zählt gegen den Shop (Allgemein), bis Sevio gepflegt ist
    const klein = c.umsatz < 0.005 * shop28; // neue Kategorie mit Plan, noch kaum Umsatz → Shop-Werte bis echte Zahlen da sind
    const wq = c.umsatzMitEK > 0 ? c.ek / c.umsatzMitEK : (shopMitEK > 0 ? shopEK / shopMitEK : 0.35);
    const db = klein ? (shopDB ?? 0.5) : 1 - wq - c.var / c.umsatz;
    const faktor = !klein && c.mainOwnNet > 0 ? c.mainOrderNet / c.mainOwnNet : 1;
    kat[name] = { name, umsatz: r2(c.umsatz), db: r4(db), faktor: r4(faktor), erlaubt: 0, gewinnschwelle: r4(db * faktor), spend14: 0, spendMeta14: 0, spendGoogle14: 0, umsatzMeta14: 0, quote14: null, ampel: null, kampagnen: 0 };
  }
  for (const name of mitPlan) if (!kat[name] && name !== OHNE && name !== ALLGEMEIN) {
    const db = shopDB ?? 0.5;
    kat[name] = { name, umsatz: 0, db: r4(db), faktor: 1, erlaubt: 0, gewinnschwelle: r4(db), spend14: 0, spendMeta14: 0, spendGoogle14: 0, umsatzMeta14: 0, quote14: null, ampel: null, kampagnen: 0 };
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
  const allg: Kat = { name: ALLGEMEIN, umsatz: r2(shop28), db: r4(shopDB ?? 0), faktor: 1, erlaubt: RULES.shopQuote, gewinnschwelle: r4(shopDB ?? 0), spend14: 0, spendMeta14: 0, spendGoogle14: 0, umsatzMeta14: 0, quote14: null, ampel: null, kampagnen: 0 };
  kat[ALLGEMEIN] = allg;

  // ---- 2) Anzeigen → Kategorie über den Link
  lookupFehler = []; failedThisRun.clear(); lookupBudget = 6;
  const map: Record<string, string> = JSON.parse((await env.KV.get(KV_LINKMAP)) ?? "{}");
  const adIds = [...new Set(((ins.levels.ad?.rows ?? []) as any[]).filter((a) => a.spend > 0 && a.ad_id).map((a) => a.ad_id as string))];
  const adLink = await fetchAdLinks(env, adIds, 1);
  const adCat: Record<string, string> = {};
  for (const [id, link] of Object.entries(adLink)) {
    const c = await categoryOfLink(env, link, map);
    adCat[id] = kat[c] ? c : ALLGEMEIN; // Kategorie ohne nennenswerten Umsatz → Allgemein
  }
  await env.KV.put(KV_LINKMAP, JSON.stringify(map), { expirationTtl: LINK_TTL });
  // Anzeigen auf ausverkaufte Produkte markieren (nur Hinweis, ändert keine Empfehlung)
  const adHandle: Record<string, string> = {};
  for (const [id, link] of Object.entries(adLink)) { const h = handleFromLink(link as string); if (h.kind === "product" && h.handle) adHandle[id] = h.handle.toLowerCase(); }
  const soldOut = await soldOutHandles(env, Object.values(adHandle)).catch(() => new Set<string>());
  // Reichweite je beworbenem Produkt (Can, 11.12.2026)
  const saisonEnde = RULES.saisonEnden.find((d) => d >= today) ?? null;
  const tageBisSaisonende = saisonEnde ? Math.round((Date.parse(saisonEnde) - Date.parse(today)) / 86400000) : Infinity;
  const knappGrenze = Math.min(RULES.bestandKnappTage, tageBisSaisonende);
  const reich = await reichweiteByTitle(env, today).catch((e) => { return {} as Record<string, { bestand: number; proTag: number; titel: string }>; });
  const adKnapp: Record<string, { produkt: string; tage: number }> = {};
  for (const [id, h] of Object.entries(adHandle)) {
    const pid = HANDLE_PID[h], r = pid ? reich[pid] : null;
    if (r && r.bestand <= 0) { soldOut.add(h); continue; } // ausverkauft laut Lager (Shop-Seite aus dem Worker nicht lesbar)
    if (!r || r.proTag <= 0) continue;
    const tage = r.bestand / r.proTag;
    if (tage < knappGrenze) adKnapp[id] = { produkt: r.titel.split(" | ")[0] || h, tage };
  }
  const zielKnapp: Record<string, { produkt: string; tage: number; spend: number }[]> = {};
  const spendJe: Record<string, number> = {};
  for (const a of (ins.levels.ad?.rows ?? []) as any[]) {
    if (!(a.spend > 0)) continue;
    for (const key of [a.campaign_id, a.adset_id].filter(Boolean)) spendJe[key] = (spendJe[key] ?? 0) + a.spend;
    const kn = adKnapp[a.ad_id]; if (!kn) continue;
    for (const key of [a.campaign_id, a.adset_id].filter(Boolean)) { const l = (zielKnapp[key] ??= []); const e = l.find((x) => x.produkt === kn.produkt); if (e) e.spend += a.spend; else l.push({ produkt: kn.produkt, tage: kn.tage, spend: a.spend }); }
  }
  const adSoldOut: Record<string, string> = {};
  for (const [id, h] of Object.entries(adHandle)) if (soldOut.has(h)) adSoldOut[id] = h;
  const zielAus: Record<string, { produkt: string; spend: number }[]> = {};
  for (const a of (ins.levels.ad?.rows ?? []) as any[]) {
    const h = adSoldOut[a.ad_id]; if (!h || !(a.spend > 0)) continue;
    for (const key of [a.campaign_id, a.adset_id].filter(Boolean)) { const l = (zielAus[key] ??= []); const e = l.find((x) => x.produkt === h); if (e) e.spend += a.spend; else l.push({ produkt: h, spend: a.spend }); }
  }

  // ---- 3) Google laden (Markensuche bleibt außen vor)
  let goog: Awaited<ReturnType<typeof loadGoogle>> | null = null;
  if (googleConfigured(env)) {
    try { goog = await loadGoogle(env, since, until, shift(since, -tageFenster), shift(since, -1)); }
    catch (e) { hinweise.push("Google nicht verfügbar: " + String((e as Error).message).slice(0, 160)); }
  } else hinweise.push("Google nicht angebunden.");
  if (goog?.fehler.length) hinweise.push(...goog.fehler.map((f) => "Google – " + f));
  const isBrand = (n: string) => RULES.googleMarkeRegex.test(n);
  const gCamps = (goog?.campaigns ?? []).filter((c) => c.name && !isBrand(c.name));
  const gBrand = (goog?.campaigns ?? []).filter((c) => c.name && isBrand(c.name));
  const gSpend = gCamps.reduce((a, c) => a + c.spend, 0), gSpendVor = (goog?.campaigns ?? []).filter((c) => !isBrand(c.name)).reduce((a, c) => a + c.spendVor, 0);
  const gBrandSpend = gBrand.reduce((a, c) => a + c.spend, 0);

  // ---- 4) Kampagnen bewerten (gleiche Regeln für alle Kanäle, eigene Hürde je Kanal)
  const campRows: any[] = ins.levels.campaign?.rows ?? [];
  const adRows: any[] = ins.levels.ad?.rows ?? [];
  const adsetRows: any[] = ins.levels.adset?.rows ?? [];
  const lastChange: Record<string, string> = {};
  // 2-Tage-Sperre nur für Budgetänderungen: Kampagnen-Budget sperrt die Kampagne, Anzeigengruppen-Budget nur diese Anzeigengruppe.
  // Status-Änderungen (z. B. eine Anzeige pausiert) sperren nichts. Alte Einträge ohne Art zählen wie bisher auf die Kampagne.
  const setLC = (k: string, t: string) => { if (!lastChange[k] || t > lastChange[k]) lastChange[k] = t; };
  for (const ch of (acts?.changes ?? []) as any[]) {
    if (ch.kind === "status") continue;
    if (ch.kind === "budget" && ch.level === "adset" && ch.object_id) setLC("as:" + ch.object_id, ch.changed_at);
    else if (ch.kind === "budget" && ch.level === "ad") continue;
    else setLC(ch.campaign_id, ch.changed_at);
  }
  // Freigaben aus der Steuerung sofort als Änderung zählen (Meta-Historie kommt teils verzögert)
  try {
    const flog: any[] = JSON.parse((await env.KV.get("steu:budgetlog:v1")) ?? "[]");
    for (const e of flog) if (e.ok && e.id) { if (e.kanal === "Google") lastChange["g:" + e.id] = e.at > (lastChange["g:" + e.id] ?? "") ? e.at : lastChange["g:" + e.id]; else { setLC(e.id, e.at); setLC("as:" + e.id, e.at); } }
  } catch { /* ohne Protokoll */ }
  for (const [id, t] of Object.entries(goog?.lastChange ?? {})) if (String(t) > (lastChange["g:" + id] ?? "")) lastChange["g:" + id] = t as string;
  const halten: Record<string, string> = JSON.parse((await env.KV.get(KV_HALTEN)) ?? "{}");
  const neuHalten: Record<string, string> = {};

  // Notbremse: alle gesteuerten Kanäle (Meta + Google ohne Marke)
  const metaSpend = ins.levels.campaign?.totals?.spend ?? 0;
  const metaPrev = ins.levels.campaign?.totals?.previous?.spend ?? 0;
  const dSpend = (metaSpend + gSpend) - (metaPrev + gSpendVor), dUmsatz = net14 - netPrev14;
  const aktionAktiv = !!(aktion?.von && aktion?.bis && aktion.von <= today && today <= aktion.bis);
  let notbremse = false;
  if (!aktionAktiv && dSpend > 0) notbremse = dUmsatz <= 0 || dSpend / dUmsatz > RULES.notbremseCent;
  const phase = RULES.phasen.find((f) => today >= f.von && today <= f.bis) ?? null;
  // Keine festen Anpassungstage mehr (Can, 02.01.2027): jede Gruppe darf sich ändern, sobald ihre 48-h-Sperre abgelaufen ist
  const istAnpassungstag = true;

  const kampagnen: any[] = [];
  let spendAllg = 0, spendGesamt = 0;

  type Pend = { x: any; quote: number | null; erlaubt: number; schwelle: number; hauptKat: string; catSpend: Record<string, number>; sum: number };
  const pending: Pend[] = [];
  const bewerte = (x: { aktiv: boolean; key: string; sperrKey?: string; kampagne?: string; ebene?: "Kampagne" | "Anzeigengruppe"; kanal: "Meta" | "Google"; id: string; name: string; spend: number; kaeufe: number; umsatz: number; alter: number | null; budget: number | null; catSpend: Record<string, number>; catValue?: Record<string, number> }) => {
    const catSpend = Object.keys(x.catSpend).length ? x.catSpend : { [ALLGEMEIN]: x.spend };
    const sum = Object.values(catSpend).reduce((a, b) => a + b, 0) || 1;
    const erlaubt = Object.entries(catSpend).reduce((a, [n, s]) => a + (kat[n]?.erlaubt ?? RULES.shopQuote) * s / sum, 0);
    const schwelle = Object.entries(catSpend).reduce((a, [n, s]) => a + (kat[n]?.gewinnschwelle ?? allg.gewinnschwelle) * s / sum, 0);
    const hauptKat = Object.entries(catSpend).sort((a, b) => b[1] - a[1])[0][0];
    const vSum = x.catValue ? Object.values(x.catValue).reduce((a, b) => a + b, 0) : 0;
    for (const [n, s] of Object.entries(catSpend)) {
      const k0 = kat[n] ?? kat[ALLGEMEIN];
      const share = s / sum;
      const vShare = x.catValue && vSum > 0 ? (x.catValue[n] ?? 0) / vSum : share;
      k0.spend14 += x.spend * share;
      k0.umsatzMeta14 += x.umsatz * vShare;
      if (x.kanal === "Meta") k0.spendMeta14 += x.spend * share; else k0.spendGoogle14 += x.spend * share;
    }
    (kat[hauptKat] ?? kat[ALLGEMEIN]).kampagnen++;
    spendGesamt += x.spend; spendAllg += x.spend * ((catSpend[ALLGEMEIN] ?? 0) / sum);

    const quote = x.umsatz > 0 ? x.spend / x.umsatz : null;
    pending.push({ x, quote, erlaubt, schwelle, hauptKat, catSpend, sum });
  };

  // Meta: Kategorie über den Ziel-Link der Anzeigen.
  // CBO (Budget auf Kampagne) → Bewertung je Kampagne. ABO (Budget auf Anzeigengruppen) → Bewertung je Anzeigengruppe,
  // weil dort das Budget sitzt und jede Gruppe eine eigene Kategorie haben kann.
  const alterVon = (t: string | null | undefined) => (t ? Math.floor((now - Date.parse(t)) / 86400000) : null);
  const catSpendOf = (match: (a: any) => boolean) => {
    const cs: Record<string, number> = {};
    for (const a of adRows) if (a.spend > 0 && match(a)) { const cat = adCat[a.ad_id] ?? ALLGEMEIN; cs[cat] = (cs[cat] ?? 0) + a.spend; }
    return cs;
  };
  for (const c of campRows) {
    if (!c.in_current || c.spend <= 0) continue;
    const gruppen = adsetRows.filter((r) => r.campaign_id === c.campaign_id && r.in_current && r.spend > 0);
    const abo = c.daily_budget == null && c.lifetime_budget == null && gruppen.some((g) => g.daily_budget != null || g.lifetime_budget != null);
    if (abo) {
      for (const g of gruppen) bewerte({
        aktiv: c.effective_status === "ACTIVE" && g.effective_status === "ACTIVE",
        key: "as:" + g.adset_id, sperrKey: c.campaign_id, kanal: "Meta", id: g.adset_id, name: g.adset_name ?? g.adset_id,
        kampagne: c.campaign_name, ebene: "Anzeigengruppe", spend: g.spend, kaeufe: g.purchases,
        umsatz: (g.purchase_value / RULES.vat) * RULES.metaFaktor,
        alter: alterVon(g.created_time ?? c.created_time), budget: g.daily_budget ?? null,
        catSpend: catSpendOf((a) => a.adset_id === g.adset_id),
      });
      continue;
    }
    bewerte({
      aktiv: c.effective_status === "ACTIVE",
      key: c.campaign_id, kanal: "Meta", id: c.campaign_id, name: c.campaign_name, ebene: "Kampagne", spend: c.spend, kaeufe: c.purchases,
      umsatz: (c.purchase_value / RULES.vat) * RULES.metaFaktor,
      alter: alterVon(c.created_time), budget: c.daily_budget ?? null,
      catSpend: catSpendOf((a) => a.campaign_id === c.campaign_id),
    });
  }

  // Google: Kategorie über die beworbenen Produkte (Shopping/PMax), sonst über die Zielseite
  const gShare: Record<string, Record<string, number>> = {};
  for (const c of gCamps) {
    if (c.spend <= 0) continue;
    const catSpend: Record<string, number> = {}, catValue: Record<string, number> = {};
    let zugeordnet = 0;
    for (const p of goog!.products) if (p.campaignId === c.id) {
      const cat = katOfProductId(p.productId) ?? OHNE;
      const k1 = kat[cat] ? cat : ALLGEMEIN;
      catSpend[k1] = (catSpend[k1] ?? 0) + p.spend; catValue[k1] = (catValue[k1] ?? 0) + p.value; zugeordnet += p.spend;
    }
    if (zugeordnet <= 0) {
      for (const l of goog!.landings) if (l.campaignId === c.id && l.spend > 0) {
        const cat = await categoryOfLink(env, l.url, map);
        const k1 = kat[cat] ? cat : ALLGEMEIN;
        catSpend[k1] = (catSpend[k1] ?? 0) + l.spend; zugeordnet += l.spend;
      }
    }
    // Rest ohne Produkt/Zielseite (z. B. Asset-Anzeigen) anteilig wie der zugeordnete Teil, sonst Allgemein
    const rest = c.spend - zugeordnet;
    if (rest > 0.5) {
      if (zugeordnet > 0) for (const n of Object.keys(catSpend)) catSpend[n] += rest * catSpend[n] / zugeordnet;
      else catSpend[ALLGEMEIN] = (catSpend[ALLGEMEIN] ?? 0) + rest;
    }
    gShare[c.id] = catSpend;
    bewerte({
      aktiv: c.status === "ENABLED",
      key: "g:" + c.id, kanal: "Google", id: c.id, name: c.name, spend: c.spend, kaeufe: c.conversions,
      umsatz: (c.value / RULES.vat) * RULES.googleFaktor,
      alter: c.start ? Math.floor((now - Date.parse(c.start + "T00:00:00Z")) / 86400000) : null,
      budget: c.budgetTag, catSpend, catValue: Object.keys(catValue).length ? catValue : undefined,
    });
  }

  // ---- Budget im laufenden Monat (1. bis gestern) je Kategorie und Plattform – für die Budget-Ansicht, nicht für die Regeln
  const monthStart = today.slice(0, 8) + "01";
  type MS = { meta: number; google: number; metaUmsatz: number; googleUmsatz: number; metaKaeufe: number; googleKaeufe: number };
  const monat: Record<string, MS> = {};
  for (const n of Object.keys(kat)) monat[n] = { meta: 0, google: 0, metaUmsatz: 0, googleUmsatz: 0, metaKaeufe: 0, googleKaeufe: 0 };
  if (until >= monthStart) {
    // Meta je Tag (29.12.2026): Der ganze Monat auf Anzeigen-Ebene in einem Abruf lief nachts in die Meta-Abfragegrenze,
    // dann blieb der Monatsstand tagelang stehen. Jetzt wird jeder Tag einzeln gemerkt; abgerufen werden nur fehlende Tage
    // und die letzten 3 Tage (Käufe werden bei Meta nachgebucht). Ältere Tage kommen aus dem Speicher.
    try {
      type TagW = Record<string, { meta: number; metaUmsatz: number; metaKaeufe: number }>;
      const tage: string[] = []; for (let d = monthStart; d <= until; d = shift(d, 1)) tage.push(d);
      const frischAb = shift(until, -2);
      const cache: Record<string, TagW | null> = {};
      await Promise.all(tage.map(async (d) => { cache[d] = JSON.parse((await env.KV.get("steu:metatag:v1:" + d)) ?? "null"); }));
      // Startwert: alter Monatsblock (bis zum Tag seines Abrufs) für Tage, die noch nicht einzeln gespeichert sind
      const block = JSON.parse((await env.KV.get("steu:monatmeta:v1")) ?? "null");
      const blockBis: string | null = block?.von === monthStart ? (block.bis ?? String(block.generatedAt).slice(0, 10)) : null;
      const nutzeBlock = !!blockBis && tage.filter((d) => d <= blockBis).every((d) => !cache[d]);
      const holen = tage.filter((d) => d >= frischAb || (!cache[d] && !(nutzeBlock && d <= blockBis!))).slice(-8);
      const fehler: string[] = [];
      for (const d of holen) {
        const im = await get(`/meta/insights.json?since=${d}&until=${d}&level=ad`).catch((e: any) => ({ error: String(e?.message ?? e) }));
        const rows: any[] = (im?.levels?.ad?.rows ?? []).filter((a: any) => a.spend > 0 && a.ad_id);
        if (!rows.length) { if (im?.error) fehler.push(`${d.slice(8, 10)}.${d.slice(5, 7)}.: ${String(im.error).slice(0, 60)}`); continue; }
        const fehlend = rows.map((a) => a.ad_id as string).filter((id) => !adCat[id]);
        if (fehlend.length) {
          const ln = await fetchAdLinks(env, fehlend, 2);
          for (const [id, l] of Object.entries(ln)) { const c = await categoryOfLink(env, l, map); adCat[id] = kat[c] ? c : ALLGEMEIN; }
        }
        const t: TagW = {};
        for (const a of rows) { const n = adCat[a.ad_id] ?? ALLGEMEIN; const m = (t[n] ??= { meta: 0, metaUmsatz: 0, metaKaeufe: 0 }); m.meta += a.spend; m.metaUmsatz += (Number(a.purchase_value) || 0) / RULES.vat * RULES.metaFaktor; m.metaKaeufe += Number(a.purchases) || 0; }
        cache[d] = t;
        await env.KV.put("steu:metatag:v1:" + d, JSON.stringify(t), { expirationTtl: 70 * 86400 });
      }
      const add = (n: string, x: { meta: number; metaUmsatz: number; metaKaeufe: number }) => { const m = monat[n] ?? monat[ALLGEMEIN]; m.meta += x.meta; m.metaUmsatz += x.metaUmsatz; m.metaKaeufe += x.metaKaeufe; };
      if (nutzeBlock) for (const [n, x] of Object.entries(block.kategorien) as any) add(n, x);
      const ohne: string[] = [];
      for (const d of tage) {
        if (nutzeBlock && d <= blockBis!) continue;
        const t = cache[d]; if (!t) { ohne.push(d); continue; }
        for (const [n, x] of Object.entries(t)) add(n, x);
      }
      if (ohne.length) hinweise.push(`Meta-Monatszahlen: ${ohne.length} Tag(e) fehlen noch (${ohne.map((d) => d.slice(8, 10) + "." + d.slice(5, 7) + ".").join(", ")})${fehler.length ? " – " + fehler.join("; ") : ""}. Werden beim nächsten Lauf nachgeholt.`);
    } catch (e) { hinweise.push("Monats-Spend Meta: " + String((e as Error).message).slice(0, 120)); }
    if (goog) {
      try {
        const gm = await loadGoogle(env, monthStart, until, monthStart, monthStart);
        for (const c of gm.campaigns) {
          if (!c.name || isBrand(c.name) || c.spend <= 0) continue;
          const sh = gShare[c.id] ?? { [ALLGEMEIN]: 1 };
          const tot = Object.values(sh).reduce((a, b) => a + b, 0) || 1;
          for (const [n, v] of Object.entries(sh)) { const m = monat[n] ?? monat[ALLGEMEIN], f = v / tot; m.google += c.spend * f; m.googleUmsatz += c.value / RULES.vat * RULES.googleFaktor * f; m.googleKaeufe += c.conversions * f; }
        }
      } catch (e) { hinweise.push("Monats-Spend Google: " + String((e as Error).message).slice(0, 120)); }
    }
  }
  for (const n of Object.keys(monat)) { const m = monat[n]; monat[n] = { meta: r2(m.meta), google: r2(m.google), metaUmsatz: r2(m.metaUmsatz), googleUmsatz: r2(m.googleUmsatz), metaKaeufe: Math.round(m.metaKaeufe), googleKaeufe: Math.round(m.googleKaeufe) }; }


  // Stufe 1: „Allgemein“-Werbung nach Umsatzanteil (14 T) auf die Kategorien verteilen, dann Shop-Umsatz gegen gesamte Werbung
  const allgSpend = kat[ALLGEMEIN]?.spend14 ?? 0;
  const u14Sum = Object.entries(kat14).filter(([n]) => n !== OHNE && kat[n] && n !== ALLGEMEIN).reduce((a, [, v]) => a + v, 0);
  for (const x of Object.values(kat)) {
    if (x.name === ALLGEMEIN) continue;
    const u = kat14[x.name] ?? 0, anteil = u14Sum ? allgSpend * u / u14Sum : 0, ges = x.spend14 + anteil;
    x.umsatzShop14 = r2(u); x.spendAllgAnteil14 = r2(anteil); x.spendGesamt14 = r2(ges);
    x.quoteShop14 = u > 0 ? r4(ges / u) : null;
    x.stufe1 = x.quoteShop14 == null ? null : x.quoteShop14 <= x.erlaubt ? "mehr" : x.quoteShop14 <= x.gewinnschwelle ? "halten" : "weniger";
  }

  // Wachstumsmodus (Can, 07.12.2026): Kategorie über Plan und Shop unter 25 % → darf über die erlaubte Quote wachsen,
  // solange der zusätzliche Werbe-Euro (letzte 3 Tage gegen die Tage davor) unter 40 % Quote bleibt.
  // Saisonale Hochrechnung (Can, 11.12.2026): Ist + Vorjahres-Rest (nach Datum) × Tempo der letzten 8 Tage gegen dieselben Wochentage im Vorjahr
  const saison = await (async () => {
    if (!planData || until.slice(5, 7) !== "12") return null;
    const l8von = shift(until, -7);
    let lyWd = 0; for (let i = 0; i < 8; i++) { const vj = VJ_DEZ[String(Number(shift(until, -i).slice(8, 10)) + 1).padStart(2, "0")]; if (vj != null) lyWd += vj; }
    const [mtd, l8] = await Promise.all([wahrerUmsatz(env, until.slice(0, 8) + "01", until), wahrerUmsatz(env, l8von, until)]);
    const restTage = Object.keys(VJ_DEZ).filter((x) => x > until.slice(8, 10));
    const lyRest = restTage.reduce((a, x) => a + VJ_DEZ[x], 0);
    // Tempo über die Saison (Can, 21.12.2026): statt nur der letzten 8 Tage alle Monatstage gegen dieselben Wochentage im Vorjahr,
    // ohne Aktionstage (Nachlauf nach Aktionsende, Ausreißer > 1,6 × Median in einem der Jahre) und ohne die Versandschluss-Tage (Phase „keinHoch“),
    // weil der Versandschluss je Jahr an einem anderen Tag liegt.
    const tage = await tagesUmsatz(env, until.slice(0, 8) + "01", until).catch(() => null);
    let tempoSaison: number | null = null, saisonTage: string[] = [];
    if (tage) {
      const vs = RULES.phasen.filter((ph: any) => ph.keinHoch);
      const nachAktion = (d: string) => RULES.aktionsEnden.some((e: string) => d > e && d <= shift(e, RULES.nachlaufTage));
      const kand = Object.keys(tage).filter((d) => !nachAktion(d) && !vs.some((ph: any) => d >= ph.von && d <= ph.bis))
        .filter((d) => VJ_DEZ[String(Number(d.slice(8, 10)) + 1).padStart(2, "0")] != null);
      const med = (a: number[]) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 0; };
      const vjOf = (d: string) => VJ_DEZ[String(Number(d.slice(8, 10)) + 1).padStart(2, "0")];
      const mT = med(kand.map((d) => tage[d])), mV = med(kand.map(vjOf));
      saisonTage = kand.filter((d) => tage[d] <= 1.6 * mT && vjOf(d) <= 1.6 * mV);
      const sT = saisonTage.reduce((a, d) => a + tage[d], 0), sV = saisonTage.reduce((a, d) => a + vjOf(d), 0);
      if (saisonTage.length >= 5 && sV > 0) tempoSaison = sT / sV;
    }
    const tempo8 = lyWd > 0 ? l8.gesamt / lyWd : null;
    const tempo = tempoSaison ?? tempo8;
    // Nach dem Versandschluss (Can, 23.12.2026): die Tage bis Heiligabend laufen nicht im Saison-Tempo. Für die restlichen Tage der
    // Versandschluss-Phase zählt das Tempo seit dem Versandschluss (nach Datum gegen das Vorjahr, weil Weihnachten am Datum hängt),
    // ab dem 25. wieder das Saison-Tempo. Untere Grenze: alle Resttage im Tempo seit Versandschluss.
    const vsPhase = RULES.phasen.find((ph: any) => ph.keinHoch) ?? null;
    let tempoVS: number | null = null, vsTage: string[] = [];
    if (tage && RULES.versandschluss) {
      vsTage = Object.keys(tage).filter((d) => d > RULES.versandschluss && d <= until && VJ_DEZ[d.slice(8, 10)] != null).sort();
      const sT = vsTage.reduce((a, d) => a + tage[d], 0), sV = vsTage.reduce((a, d) => a + VJ_DEZ[d.slice(8, 10)], 0);
      if (vsTage.length >= 2 && sV > 0) tempoVS = sT / sV;
    }
    const inVS = (dd: string) => !!vsPhase && tempoVS != null && dd <= vsPhase.bis.slice(8, 10);
    const lyRestVS = restTage.filter(inVS).reduce((a, x) => a + VJ_DEZ[x], 0);
    const lyRestNach = lyRest - lyRestVS;
    const restProj = tempo != null ? lyRestVS * (tempoVS ?? tempo) + lyRestNach * tempo : 0;
    const restUnten = tempo != null ? lyRest * Math.min(tempoVS ?? tempo, tempo) : 0;
    return tempo != null && lyWd > 0 ? { ty: l8.gesamt, lyWd, tempo, tempo8, tempoSaison, saisonTage, tempoVS, vsTage, lyRest, lyRestVS, restProj, restUnten, M: l8.gesamt > 0 ? restProj / l8.gesamt : 0, katL8: l8.kat, katMtd: mtd.kat, istGesamt: mtd.gesamt, restTage } : null;
  })().catch(() => null);
  // Außerhalb Dezember (Can, 02.01.2027): Ist ebenfalls als netto + Versand − Retouren, damit Plan-Block und Shop-Block dieselbe Zahl zeigen
  if (!saison && planData) {
    try {
      const mtd = await wahrerUmsatz(env, until.slice(0, 8) + "01", until);
      for (const r of planData.kategorien as any[]) {
        const neu = mtd.kat[r.kategorie] ?? r.ist, f = r.ist > 0 ? neu / r.ist : 1;
        r.hochrechnung = r2((r.hochrechnung ?? 0) * f); r.ist = r2(neu);
        r.erreichung = r.plan > 0 ? r4(r.hochrechnung / r.plan) : null;
        r.ampel = r.erreichung == null ? null : r.erreichung >= RULES.planGruen ? "gruen" : r.erreichung >= RULES.planGelb ? "gelb" : "rot";
      }
      const fG = planData.gesamt.ist > 0 ? mtd.gesamt / planData.gesamt.ist : 1;
      planData.gesamt.ist = r2(mtd.gesamt); planData.gesamt.hochrechnung = r2(planData.gesamt.hochrechnung * fG);
      planData.gesamt.erreichung = planData.gesamt.plan > 0 ? r4(planData.gesamt.hochrechnung / planData.gesamt.plan) : null;
    } catch { /* bleibt bei Produkt-Netto */ }
  }
  if (saison && planData) {
    for (const r of planData.kategorien as any[]) {
      r.ist = r2(saison.katMtd[r.kategorie] ?? 0);
      const h = r.ist + (saison.katL8[r.kategorie] ?? 0) * saison.M;
      r.hochrechnung = r2(h); r.erreichung = r.plan > 0 ? r4(h / r.plan) : null;
      r.ampel = r.erreichung == null ? null : r.erreichung >= RULES.planGruen ? "gruen" : r.erreichung >= RULES.planGelb ? "gelb" : "rot";
    }
    const th = (planData.kategorien as any[]).reduce((a, r) => a + r.hochrechnung, 0);
    planData.gesamt.ist = r2(saison.istGesamt); planData.gesamt.hochrechnung = r2(th); planData.gesamt.erreichung = planData.gesamt.plan > 0 ? r4(th / planData.gesamt.plan) : null;
    planData.hinweis = "Plan = Sevio-Umsatzplan (Sandy), je Kategorie nach Anteil am Waren-Forecast verteilt; „mit Ware möglich“ = Waren-Forecast. Ist = Umsatz netto + Versand − Retouren (Shopify). Hochrechnung nach Vorjahresverlauf: Ist + Rest des Vorjahresmonats × Tempo der Saison gegen dieselben Wochentage im Vorjahr (ohne Aktionstage und ohne Versandschluss-Tage); nach dem Versandschluss laufen die Tage bis Heiligabend im Tempo seit Versandschluss.";
  }
  const shopSpendMtd = Object.values(monat).reduce((a, m) => a + m.meta + m.google, 0);
  const shopQuoteMtd = planData && planData.gesamt.ist > 0 && shopSpendMtd > 0 ? shopSpendMtd / planData.gesamt.ist : null;
  let recentMeta: Record<string, number> | null = null;
  const r0 = shift(until, -2), baseTage = tageFenster - 3;
  if (planData && baseTage >= 2) {
    try {
      const ir = await get(`/meta/insights.json?since=${r0}&until=${until}&level=ad`);
      const rows: any[] = (ir?.levels?.ad?.rows ?? []).filter((a: any) => a.spend > 0 && a.ad_id);
      if (rows.length) { recentMeta = {}; for (const a of rows) { const c = adCat[a.ad_id] ?? ALLGEMEIN; recentMeta[c] = (recentMeta[c] ?? 0) + a.spend; } }
    } catch { /* ohne Zusatz-Euro-Messung */ }
  }
  // Tägliche Shop-Sicherung beim Budgetaufbau (Can, 14.12.2026)
  let shopBremse: { aktiv: boolean; zusatz: number | null; info: string } = { aktiv: false, zusatz: null, info: "Werbung zuletzt nicht gestiegen – noch nicht messbar" };
  if (recentMeta) {
    const sR = Object.values(recentMeta).reduce((a, v) => a + v, 0);
    const sB = Math.max(0, Object.values(kat).reduce((a, x) => a + (x.spendMeta14 ?? 0), 0) - sR);
    let uR = 0, uB = 0;
    for (const t of Object.values(katTag)) for (const [d0, v] of Object.entries(t)) { if (d0 >= r0 && d0 <= until) uR += v; else if (d0 >= since && d0 < r0) uB += v; }
    const sRd = sR / 3, sBd = sB / baseTage, uRd = uR / 3, uBd = uB / baseTage;
    if (sBd > 0 && sRd > sBd * 1.1) {
      const z = uRd > uBd ? (sRd - sBd) / (uRd - uBd) : Infinity;
      shopBremse = { aktiv: z > RULES.shopZusatzMax, zusatz: isFinite(z) ? r4(z) : 99, info: `Meta ${eur(sBd)} → ${eur(sRd)}/Tag, Umsatz ${eur(uBd)} → ${eur(uRd)}/Tag` };
    }
  }
  for (const x of Object.values(kat)) {
    if (x.name === ALLGEMEIN || x.stufe1 !== "halten") continue;
    const pk = planData?.kategorien.find((q: any) => q.kategorie === x.name);
    const ueber = pk?.erreichung != null && pk.erreichung >= RULES.wachstumAbErreichung;
    const shopOk = shopQuoteMtd != null && shopQuoteMtd < RULES.shopQuote;
    let zusatz: number | null = null, messbar = false, info = "";
    if (recentMeta) {
      const t = katTag[x.name] ?? {};
      let uR = 0, uB = 0; for (const [d0, v] of Object.entries(t)) { if (d0 >= r0 && d0 <= until) uR += v; else if (d0 >= since && d0 < r0) uB += v; }
      const sR = recentMeta[x.name] ?? 0, sB = Math.max(0, x.spendMeta14 - sR);
      const sRd = sR / 3, sBd = sB / baseTage, uRd = uR / 3, uBd = uB / baseTage;
      if (sBd > 0 && sRd > sBd * 1.1) { messbar = true; zusatz = uRd > uBd ? (sRd - sBd) / (uRd - uBd) : Infinity; info = `Werbung ${eur(sBd)} → ${eur(sRd)}/Tag, Umsatz ${eur(uBd)} → ${eur(uRd)}/Tag`; }
      else info = "Werbung zuletzt nicht gestiegen – zusätzlicher Euro noch nicht messbar";
    }
    const zuTeuer = messbar && zusatz != null && zusatz > RULES.wachstumMaxZusatzQuote;
    x.wachstum = { ueberPlan: !!ueber, shopQuoteMtd: shopQuoteMtd == null ? null : r4(shopQuoteMtd), zusatzQuote: zusatz == null || !isFinite(zusatz) ? (zusatz === Infinity ? 99 : null) : r4(zusatz), info, aktiv: false, grund: "" };
    if (!ueber) x.wachstum.grund = "Kategorie nicht über Plan";
    else if (!shopOk) x.wachstum.grund = `Shop-Quote seit dem 1. bei ${pct(shopQuoteMtd ?? 0)} – kein Platz im 25-%-Topf`;
    else if (zuTeuer) x.wachstum.grund = `zusätzlicher Euro zu teuer (${zusatz === Infinity ? "kein Mehrumsatz" : pct(zusatz!)} > ${pct(RULES.wachstumMaxZusatzQuote)})`;
    else { x.stufe1 = "wachsen"; x.wachstum.aktiv = true; x.wachstum.grund = `über Plan (${pct(pk.erreichung)}), Shop bei ${pct(shopQuoteMtd!)} – darf wachsen${messbar ? `, zusätzlicher Euro ${pct(zusatz!)}` : ""}`; }
  }

  // ---- Stufe 2 + 3 (Cans Logik, 07.12.2026): Stufe 1 entscheidet je Kategorie, ob mehr/halten/weniger.
  // Plattformen und Kampagnen werden nur untereinander verglichen (Plattformzahlen zählen unter, aber ähnlich).
  if (allg) { const sh = net14 > 0 ? spendGesamt / net14 : null; allg.quoteShop14 = sh == null ? null : r4(sh); allg.stufe1 = sh == null ? null : sh <= RULES.shopQuote ? "mehr" : sh <= allg.gewinnschwelle ? "halten" : "weniger"; }
  const platAgg: Record<string, Record<string, { spend: number; umsatz: number; kaeufe: number }>> = {};
  for (const p of pending) { const a = ((platAgg[p.hauptKat] ??= {})[p.x.kanal] ??= { spend: 0, umsatz: 0, kaeufe: 0 }); a.spend += p.x.spend; a.umsatz += p.x.umsatz; a.kaeufe += p.x.kaeufe; }
  const bestPlat: Record<string, string | null> = {};
  for (const [k0, pl] of Object.entries(platAgg)) {
    const c = Object.entries(pl).filter(([, v]) => v.kaeufe >= RULES.minKaeufeStart && v.umsatz > 0).sort((a, b) => a[1].spend / a[1].umsatz - b[1].spend / b[1].umsatz);
    bestPlat[k0] = c[0]?.[0] ?? null;
  }
  for (const [k0, pl] of Object.entries(platAgg)) { const kk = kat[k0]; if (kk) { kk.plattformen = Object.fromEntries(Object.entries(pl).map(([n, v]) => [n, { spend: r2(v.spend), umsatz: r2(v.umsatz), kaeufe: Math.round(v.kaeufe) }])); kk.bestePlattform = bestPlat[k0] ?? null; } }
  // Schutz: hochgefahren wird nur, was besser ist als der Schnitt seiner Plattform (über alle Kategorien) – sonst würde „Platz 1 von 1“ mit schlechter Quote hochgefahren
  const platAvg: Record<string, number> = {};
  for (const kn of ["Meta", "Google"]) { const ps = pending.filter((q) => q.x.kanal === kn && q.x.aktiv); const sp = ps.reduce((a, q) => a + q.x.spend, 0), um = ps.reduce((a, q) => a + q.x.umsatz, 0); if (um > 0) platAvg[kn] = sp / um; }
  const bewertbar = (p: Pend) => p.x.aktiv && p.x.kaeufe >= RULES.minKaeufeStart && p.quote != null && p.quote <= p.schwelle;
  // Bewertung über 48 Stunden (Can, 29.12.2026): hoch und runter immer nach den letzten 2 vollen Tagen,
  // dann 48 h warten. Ausschalten (unter Mindestbudget) nur, wenn auch die letzten 7 Tage über der Gewinnschwelle liegen.
  const seitAend: Record<string, { ab: string; spend: number; umsatz: number; kaeufe: number }> = {};
  for (const [von, ziel] of [[since48, z48], [since7, z7]] as const) {
    if (goog) {
      try {
        const g = await loadGoogle(env, von, until, von, von);
        for (const c of g.campaigns) ziel["g:" + c.id] = { spend: c.spend, umsatz: (c.value / RULES.vat) * RULES.googleFaktor, kaeufe: c.conversions };
      } catch { /* Google ohne Kurzzeitraum */ }
    }
  }
  const qOf = (z?: Z) => (z && z.spend > 0 ? (z.umsatz > 0 ? z.spend / z.umsatz : Infinity) : null);
  for (const p of pending as any[]) {
    p.quoteFenster = p.quote; p.basis = "fenster";
    const z = z48[p.x.key];
    if (z && z.spend > 0) { const q = qOf(z); p.quote = q == null || !isFinite(q) ? null : q; p.basis = "48h"; }
  }
  // Grenzen auf Plattform-Basis umrechnen (Can, 29.12.2026): „erlaubt“ ist eine Shop-Quote (gesamte Werbung / gesamter Kategorie-Umsatz),
  // die Kampagnen-Quote zählt nur den Umsatz, den die Plattform sich zuschreibt. Faktor r = Shop-Quote / Plattform-Quote der Kategorie (14 Tage).
  // Gewinnschwelle für Kampagnen = Deckungsbeitrag ohne Korb-Faktor, weil die Plattform den ganzen Warenkorb meldet.
  const rKat = (n: string) => { const kk = kat[n]; const q14 = kk && kk.umsatzMeta14 > 0 ? kk.spend14 / kk.umsatzMeta14 : null; const r = kk?.quoteShop14 && q14 ? kk.quoteShop14 / q14 : 1; return Math.min(1, Math.max(0.75, r)); }; // Deckel: höchstens ein Drittel lockerer als die Shop-Quote – organischer Anteil ist ein Schnitt, kein Grenzwert
  for (const p of pending) {
    let e = 0, sc = 0;
    for (const [n, s0] of Object.entries(p.catSpend)) {
      const kk = kat[n] ?? allg, sh = s0 / p.sum, sN = n === ALLGEMEIN || !kat[n] ? allg.gewinnschwelle : kk.db;
      e += Math.min(kk.erlaubt / rKat(n), sN) * sh; sc += sN * sh;
    }
    p.erlaubt = e; p.schwelle = sc;
  }
  for (const p of pending) {
    if (!p.x.aktiv) continue; // ausgeschaltete Kampagnen zählen im Budget mit, bekommen aber keine Empfehlung
    const x = p.x, quote = p.quote, k0 = kat[p.hauptKat] ?? allg, s1 = k0?.stufe1 ?? null;
    // Stufe 3 vergleicht innerhalb der Kategorie (Can, 11.12.2026): Schnitt der Plattform in dieser Kategorie; „Allgemein“ gegen den ganzen Shop
    const katPA = platAgg[p.hauptKat]?.[x.kanal], avgK: number | undefined = p.hauptKat !== "Allgemein" && katPA && katPA.umsatz > 0 ? katPA.spend / katPA.umsatz : platAvg[x.kanal];
    let status: "Hoch" | "Halten" | "Runter" | "Lernen", grund: string;
    if (x.kaeufe < RULES.minKaeufeStart) {
      // Kein Kauf, obwohl schon das 3-Fache der üblichen Kosten pro Kauf (Kategorie + Plattform) ausgegeben ist → Runter (Can, 07.12.2026)
      const pa = platAgg[p.hauptKat]?.[x.kanal], cpa = pa && pa.kaeufe >= RULES.minKaeufeStart ? pa.spend / pa.kaeufe : null;
      const grenzeOhneKauf = cpa != null ? Math.min(RULES.runterAbSpend, cpa * RULES.ohneKaufFaktor) : RULES.runterAbSpend;
      if (x.kaeufe < 1 && x.spend >= grenzeOhneKauf) { status = "Runter"; grund = `kein Kauf bei ${eur(x.spend)} Spend – mehr als das ${RULES.ohneKaufFaktor}-Fache der üblichen Kosten pro Kauf in ${p.hauptKat} (${cpa != null ? eur(cpa) : "–"}) · pausieren oder Creative tauschen`; }
      else if (x.spend >= RULES.runterAbSpend && (quote == null || quote > p.schwelle)) { status = "Runter"; grund = `klarer Verlust: ${eur(x.spend)} Spend, ${Math.round(x.kaeufe)} Käufe${quote != null ? `, Quote ${pct(quote)} über Gewinnschwelle ${pct(p.schwelle)}` : ""}`; }
      else { status = "Lernen"; grund = `Startphase – ${Math.round(x.kaeufe)} Käufe seit ${since.slice(8, 10)}.${since.slice(5, 7)}. (ab ${RULES.minKaeufeStart} wird bewertet)${x.alter != null && x.alter < RULES.minAlterTage ? ` · neu, ${x.alter} Tage alt` : ""}`; }
    } else if (quote == null || quote > p.schwelle) { status = "Runter"; grund = `Quote ${quote == null ? "–" : pct(quote)} über Gewinnschwelle ${pct(p.schwelle)} – verliert Geld`; }
    else {
      // Feste Grenzen auf Meta-/Google-Basis statt Vergleich mit dem Kategorie-Schnitt (Can, 29.12.2026)
      const peers = pending.filter((q) => q.hauptKat === p.hauptKat && bewertbar(q)).sort((a, b) => (a.quote as number) - (b.quote as number));
      const platz = `Platz ${peers.indexOf(p) + 1} von ${peers.length} in ${p.hauptKat}`;
      const bp = bestPlat[p.hauptKat];
      const hinweisBp = bp && x.kanal !== bp ? ` · Hinweis: ${bp} ist in ${p.hauptKat} günstiger` : "";
      const grenze = s1 === "wachsen" ? Math.min(p.schwelle, p.erlaubt * (1 + RULES.wachstumMaxZusatzQuote)) : p.erlaubt;
      if (s1 === "weniger") { status = "Halten"; grund = `${p.hauptKat} ist insgesamt zu teuer – keine Erhöhung · Quote ${pct(quote)} · ${platz}`; }
      else if (quote <= grenze) { status = "Hoch"; grund = `Quote ${pct(quote)} unter Ziel ${pct(grenze)}${s1 === "wachsen" ? " (Kategorie über Plan, darf wachsen)" : ""} · ${platz}${hinweisBp}`; }
      else { status = "Halten"; grund = `profitabel, aber über Ziel: Quote ${pct(quote)} zwischen Ziel ${pct(grenze)} und Gewinnschwelle ${pct(p.schwelle)} – erst Creatives/Angebot verbessern · ${platz}${hinweisBp}`; }
    }
    const zk = x.kanal === "Meta" ? zielKnapp[x.id] ?? [] : [];
    const knappAnteil = zk.reduce((a, z) => a + z.spend, 0) / (spendJe[x.id] || 1);
    if (status === "Hoch" && zk.length && knappAnteil >= 0.5) {
      const z0 = [...zk].sort((a, b) => b.spend - a.spend)[0];
      status = "Halten"; grund = `Bestand knapp: ${z0.produkt} reicht noch ca. ${Math.round(z0.tage)} Tage – mehr Budget verkauft die Ware nur früher. Budget zu Produkten mit Lager verschieben`;
    }
    if (status === "Hoch" && phase?.keinHoch) { status = "Halten"; grund = `Vor Weihnachten (bis ${phase.bis.slice(8, 10)}.12.) keine Erhöhungen – Budget halten · ` + grund; }
    // Harte Grenze (Can, 14.12.2026): die Shop-Werbequote seit dem 1. darf 25 % nicht überschreiten
    if (status === "Hoch" && shopQuoteMtd != null && shopQuoteMtd >= RULES.shopQuote * 0.98) { status = "Halten"; grund += ` · Shop-Werbequote seit dem 1. bei ${pct(shopQuoteMtd)} – Grenze ${pct(RULES.shopQuote)}, keine Erhöhungen`; }
    if (status === "Hoch" && shopBremse.aktiv) { status = "Halten"; grund += ` · Shop-Sicherung: zusätzlicher Euro Umsatz kostet ${shopBremse.zusatz === 99 ? "ohne Mehrumsatz" : pct(shopBremse.zusatz!)} Werbung – keine Erhöhungen`; }
    if (status === "Hoch" && notbremse) { status = "Halten"; grund += " · Notbremse aktiv: keine Erhöhungen"; }
    const sa = seitAend[x.key] ?? null, saQuote = sa && sa.umsatz > 0 ? sa.spend / sa.umsatz : sa && sa.spend > 0 ? Infinity : null;
    if (status === "Hoch" && sa && sa.spend >= RULES.seitAenderungMinSpend && saQuote != null && saQuote > p.schwelle) {
      status = "Halten"; grund = `seit der letzten Budgetänderung (${sa.ab.slice(8, 10)}.${sa.ab.slice(5, 7)}.) schwächer: Quote ${isFinite(saQuote) ? pct(saQuote) : "ohne Umsatz"} über Gewinnschwelle ${pct(p.schwelle)} – beobachten, nicht weiter erhöhen (im Schnitt ${pct(quote ?? 0)})`;
    }
    const changed = lastChange[x.key] ?? null; // Anzeigengruppen nur über ihre eigene Budgetänderung (nicht über Geschwister in derselben Kampagne)
    const gesperrtBis = changed ? shift(changed.slice(0, 10), x.kanal === "Meta" ? RULES.sperreTageMeta : RULES.sperreTage) : null;
    // Ausnahme (Can, 29.12.2026): an diesen Tagen keine 48-h-Sperre, damit der Dezember noch geholt wird
    const gesperrt = !!(gesperrtBis && gesperrtBis > today) && !["2026-12-29"].includes(today);
    const laeuftSeitAend = !sa || (saQuote != null && isFinite(saQuote) && (avgK == null || saQuote <= avgK));
    const schrittHoch = phase && x.kanal === "Meta" && laeuftSeitAend ? phase.schrittHoch : RULES.schritt;
    const schritt = status === "Hoch" ? schrittHoch : status === "Runter" ? -RULES.schritt : 0;
    if (status === "Hoch" && schrittHoch > RULES.schritt) grund += ` · Weihnachtsphase: +${Math.round(schrittHoch * 100)} %`;
    const budgetNeu = x.budget && schritt ? (schritt > 0 ? Math.floor(x.budget * (1 + schritt)) : Math.ceil(x.budget * (1 + schritt))) : null;
    // Unter 30 € Tagesbudget lohnt sich eine Anzeigengruppe/Kampagne nicht mehr → statt kürzen ausschalten (Can, 16.12.2026)
    let aus = status === "Runter" && budgetNeu != null && budgetNeu < RULES.minBudget;
    let budgetNeuF = budgetNeu;
    if (aus) {
      const q7 = qOf(z7[x.key]);
      if (q7 != null && q7 > p.schwelle) grund += ` · am Mindestbudget, auch 7 Tage über Gewinnschwelle (Quote ${isFinite(q7) ? pct(q7) : "ohne Umsatz"}) – ausschalten`;
      else { aus = false; budgetNeuF = null; status = "Halten"; grund += ` · am Mindestbudget ${RULES.minBudget} € – nicht ausschalten, 7 Tage ${q7 == null ? "ohne Daten" : "Quote " + pct(q7)} unter Gewinnschwelle`; }
    }
    kampagnen.push({
      id: x.id, aktiv: x.aktiv, kanal: x.kanal, name: x.name, ebene: x.ebene ?? "Kampagne", kampagne: x.kampagne ?? null, status, grund, kategorie: p.hauptKat,
      kategorien: Object.fromEntries(Object.entries(p.catSpend).map(([n, v]) => [n, r4(v / p.sum)])),
      spend: r2(x.spend), kaeufe: Math.round(x.kaeufe * 10) / 10, umsatzMeta: r2(x.umsatz), quote: quote == null ? null : r4(quote),
      erlaubt: r4(p.erlaubt), gewinnschwelle: r4(p.schwelle), alterTage: x.alter,
      budgetTag: x.budget == null ? null : r2(x.budget), budgetNeu: budgetNeuF, aus,
      z48: z48[x.key] ? { von: since48, spend: r2(z48[x.key].spend), umsatz: r2(z48[x.key].umsatz), kaeufe: Math.round(z48[x.key].kaeufe * 10) / 10 } : null,
      z7: z7[x.key] ? { von: since7, spend: r2(z7[x.key].spend), umsatz: r2(z7[x.key].umsatz), kaeufe: Math.round(z7[x.key].kaeufe * 10) / 10 } : null,
      haltenTage: null, letzteAenderung: changed, gesperrtBis: gesperrt ? gesperrtBis : null,
      basis: (p as any).basis ?? "fenster", quoteFenster: (p as any).quoteFenster == null ? null : r4((p as any).quoteFenster),
      seitAenderung: sa ? { ab: sa.ab, spend: r2(sa.spend), umsatz: r2(sa.umsatz), kaeufe: sa.kaeufe, quote: saQuote == null || !isFinite(saQuote) ? null : r4(saQuote) } : null,
      bestandKnapp: x.kanal === "Meta" ? (zielKnapp[x.id] ?? []).map((z) => ({ produkt: z.produkt, tage: Math.round(z.tage), spend: r2(z.spend) })) : [],
      zielAusverkauft: x.kanal === "Meta" ? (zielAus[x.id] ?? []).map((z) => ({ produkt: z.produkt, spend: r2(z.spend) })) : [],
      jetztUmsetzen: budgetNeuF != null && schritt !== 0 && !gesperrt && (istAnpassungstag || schritt < 0), // Kürzungen jeden Tag (Can, 02.01.2027)
    });
  }
  const order = { Runter: 0, Hoch: 1, Halten: 2, Lernen: 3 } as const;
  kampagnen.sort((a, b) => order[a.status as keyof typeof order] - order[b.status as keyof typeof order] || b.spend - a.spend);
  for (const x of Object.values(kat)) {
    x.spend14 = r2(x.spend14); x.spendMeta14 = r2(x.spendMeta14); x.spendGoogle14 = r2(x.spendGoogle14); x.umsatzMeta14 = r2(x.umsatzMeta14);
    x.quote14 = x.umsatzMeta14 > 0 ? r4(x.spend14 / x.umsatzMeta14) : null;
    x.ampel = x.quote14 == null ? null : x.quote14 <= x.erlaubt ? "gruen" : x.quote14 <= x.erlaubt * 1.1 ? "gelb" : "rot";
  }

  // ---- Hebel-Check je Kategorie (Meta-Formate, Plattformen, Klaviyo, Influencer)
  const metaFormate: Record<string, { video: number; image: number; carousel: number }> = {};
  for (const a of adRows) if (a.spend > 0 && a.ad_id) {
    const k = adCat[a.ad_id] ?? ALLGEMEIN, f = adFormats[a.ad_id];
    if (!f) continue;
    (metaFormate[k] ??= { video: 0, image: 0, carousel: 0 })[f]++;
  }
  const orderProducts = new Map<string, string[]>();
  for (const o of ordersRes.orders as POrder[]) if (o.name) orderProducts.set(o.name, o.lines.map((l) => l.productId).filter(Boolean));
  let hebel: any = null;
  try {
    hebel = await buildHebel(env, {
      today,
      kategorien: Object.keys(kat).filter((k) => k !== ALLGEMEIN),
      catOfLink: async (url) => { const c = await categoryOfLink(env, url, map); return kat[c] ? c : ALLGEMEIN; },
      catOfProduct: (id) => { const c = katOfProductId(id); return c && kat[c] ? c : null; },
      orderProducts, metaFormate,
      spend: Object.fromEntries(Object.values(kat).map((x) => [x.name, { meta: x.spendMeta14, google: x.spendGoogle14 }])),
    });
  } catch (e) { hinweise.push("Hebel-Check: " + String((e as Error).message).slice(0, 120)); }

  // Produkte je Kategorie (Can, 18.12.2026): was trägt eine Kategorie, wo wird Bestand knapp, was läuft ohne Werbung
  const produkteJeKategorie = () => {
    const ab = shift(until, -13);
    const P: Record<string, { t: string; u: number; stk: number; b: number | null; proTag: number; meta: number; google: number }> = {};
    const get1 = (pid: string, t: string) => (P[pid] ??= { t, u: 0, stk: 0, b: null, proTag: 0, meta: 0, google: 0 });
    for (const o of ordersRes.orders as POrder[]) if (o.day >= ab) for (const l of o.lines) if (l.productId && l.net > 0) { const e = get1(l.productId, l.title); e.u += l.net; e.stk += l.quantity; }
    for (const [pid, r] of Object.entries(reich)) { const e = get1(pid, r.titel); e.b = r.bestand; e.proTag = r.proTag; }
    for (const a of (ins.levels.ad?.rows ?? []) as any[]) { const h = adHandle[a.ad_id], pid = h ? HANDLE_PID[h] : null; if (pid && a.spend > 0) get1(pid, P[pid]?.t ?? h).meta += a.spend; }
    for (const g of (goog?.products ?? []) as any[]) { const pid = String(g.productId ?? "").replace(/\D/g, ""); if (pid && g.spend > 0 && P[pid]) P[pid].google += g.spend; }
    const out: Record<string, any[]> = {};
    for (const [pid, e] of Object.entries(P)) {
      if (e.u <= 0 && !(e.b && e.b > 0)) continue;
      const kn = katOfProductId(pid) ?? OHNE;
      (out[kn] ??= []).push({ titel: e.t, umsatz14: r2(e.u), stueck14: e.stk, bestand: e.b, reichtTage: e.b != null && e.proTag > 0 ? Math.round(e.b / e.proTag) : null, werbungMonat: r2(e.meta + e.google) });
    }
    for (const l of Object.values(out)) l.sort((a, b) => b.umsatz14 - a.umsatz14 || (b.bestand ?? 0) - (a.bestand ?? 0));
    return out;
  };

  // Gewinn-Hochrechnung mit echten Kosten wie im Marketing-Cockpit (Can, 14.12.2026), nicht mit Sandys Plan-Kostensätzen:
  // Umsatz (netto + Versand − Retouren) − Wareneinsatz (Shopify) − DHL/Verpackung/Zahlung je Bestellung (zentrale Config)
  // − Werbung (Meta + Google inkl. Marke) − freigegebene Influencer-Provisionen − Fixkosten des Monats.
  // Rest des Monats: Kosten- und Werbequote wie bisher im Monat.
  // GoAffPro-Prüfung unabhängig von der Gewinn-Hochrechnung (Can, 02.01.2027): Vormonat + laufender Monat, nur Summen
  const ifmCheck: any = {};
  for (const [lbl, von, bis] of [["vormonat", shift(until.slice(0, 8) + "01", -1).slice(0, 8) + "01", shift(until.slice(0, 8) + "01", -1)], ["monat", until.slice(0, 8) + "01", until]] as const) {
    try { ifmCheck[lbl] = (await ifmGoaffpro(env, von, bis)) ?? { fehler: "Zugangsdaten fehlen" }; }
    catch (e) { ifmCheck[lbl] = { fehler: String((e as Error).message).slice(0, 80) }; }
  }
  const gewinnEcht = await (async () => {
    try {
      if (!planData || !saison) return null;
      const pm = planMonat(sevio, until.slice(0, 7));
      const [sum, cfg] = await Promise.all([get("/summary.json"), get("/config.json").catch(() => null)]);
      const ms = until.slice(0, 8) + "01";
      const days: any[] = (sum?.days ?? []).filter((x: any) => x.d >= ms && x.d <= until);
      if (!days.length) return null;
      const S = (k: string) => days.reduce((a, x) => a + (Number(x[k]) || 0), 0);
      const c: any = cfg ?? {};
      const ifmG = await ifmGoaffpro(env, ms, until).catch((e) => { hinweise.push("Influencer-Provisionen: " + String((e as Error).message).slice(0, 80)); return null; });
      const U = S("net") + S("ship"), orders = S("orders"), cogs = S("cogs"), werbung = S("meta") + S("goog"), ifm = ifmG ? ifmG.freigegeben : S("ifm");
      const dhl = orders * (c.ship ?? 8.37), pack = orders * (c.pack ?? 0.8), pay = (c.payPct ?? 0.0255) * U * 1.19 + (c.payFix ?? 0.16) * orders;
      const fix = (c.fixMonth ?? 158000) + (c.shopMonth ?? 2500) + (c.fremdMonth ?? 3000);
      const kostenQ = U > 0 ? (cogs + dhl + pack + pay + ifm) / U : 0, werbeQ = U > 0 ? werbung / U : 0;
      const dbBis = U - cogs - dhl - pack - pay - ifm - werbung;
      const f = (umsatz: number) => dbBis + Math.max(0, umsatz - U) * (1 - kostenQ - werbeQ) - fix;
      const hoch = planData.gesamt.ist + saison.restProj, unten = planData.gesamt.ist + saison.restUnten;
      return {
        plan: pm ? r2(gewinnNachPlan(pm, pm.umsatz, null)) : null,
        hochrechnung: r2(f(hoch)), unten: r2(f(unten)), bisher: r2(dbBis - fix * Number(until.slice(8, 10)) / Number(new Date(Date.UTC(Number(until.slice(0, 4)), Number(until.slice(5, 7)), 0)).getUTCDate())),
        basis: { umsatz: r2(U), wareneinsatzQuote: r4(U > 0 ? cogs / U : 0), kostenQuote: r4(kostenQ), werbeQuote: r4(werbeQ), influencer: r2(ifm), influencerOffen: ifmG ? ifmG.offen : null, influencerQuelle: ifmG ? "GoAffPro live" : "Dashboard-Tageswerte", fixkosten: r2(fix), bestellungen: orders },
      };
    } catch (e) { hinweise.push("Gewinn-Hochrechnung: " + String((e as Error).message).slice(0, 100)); return null; }
  })();

  return {
    hebel,
    generatedAt: new Date(now).toISOString(), influencerCheck: ifmCheck, heute: today,
    // Werbebudget laufender Monat je Plattform aus Sandys Plan (Can, 02.01.2027)
    budgetMonat: (() => { const pm = planMonat(sevio, today.slice(0, 7)); if (!pm) return null; const P = pm.prozent ?? {}, U = pm.umsatz;
      const meta = U * (P.meta_ads ?? 0) / 100, google = U * (P.google_ads ?? 0) / 100, tiktok = U * (P.tiktok_ads ?? 0) / 100, ifm = U * (P.ifm_provision ?? 0) / 100;
      return { monat: today.slice(0, 7), umsatz: U, meta: r2(meta), google: r2(google), tiktok: r2(tiktok), ifm: r2(ifm), gesamt: r2(meta + google + tiktok + ifm) }; })(), zeitraum: { since, until }, zeitraumKategorien: { since: since28, until },
    regeln: RULES, metaFaktorIstAnnahme: true,
    shop: {
      metaSpend14: r2(metaSpend), metaSpendVor14: r2(metaPrev),
      googleSpend14: r2(gSpend), googleSpendVor14: r2(gSpendVor), googleMarke14: r2(gBrandSpend),
      googleMarkeKampagnen: gBrand.map((c) => ({ name: c.name, spend: r2(c.spend) })), umsatz14: r2(net14), umsatzVor14: r2(netPrev14),
      zusatzCentJeEuro: dUmsatz > 0 ? r4(dSpend / dUmsatz) : null, notbremse, aktion: aktionAktiv ? aktion : null,
      anteilAllgemein: spendGesamt > 0 ? r4(spendAllg / spendGesamt) : null, db: shopDB == null ? null : r4(shopDB),
      istAnpassungstag, naechsterAnpassungstag: nextAdjust(today), shopBremse,
    },
    kategorien: Object.values(kat).sort((a, b) => (a.name === ALLGEMEIN ? 1 : 0) - (b.name === ALLGEMEIN ? 1 : 0) || b.umsatz - a.umsatz),
    kampagnen,
    ersatzZuordnungen: ersatzGenutzt,
    ohneSevio: ohneListe.slice(0, 30).map((x) => ({ titel: x.titel, umsatz: r2(x.umsatz) })),
    sevioStand: SEV._stand,
    sevioLive: SEV.live,
    plan: planData,
    monatSpend: { von: monthStart, bis: until, kategorien: monat },
    katTag,
    produkte: produkteJeKategorie(),
    vorschau: sevio ? await vorschau(env, sevio, today, Object.fromEntries(Object.values(kat).map((x) => [x.name, x.erlaubt]))).catch(() => null) : null,
    shopGesamt: (() => {
      // Hochrechnung nach Vorjahresverlauf (Can, 11.12.2026): Restmonat = Vorjahres-Rest × Faktor der letzten 8 Tage gegen dieselben Tage im Vorjahr
      if (!planData || !saison) return null;
      const { ty, tempo, lyRest, restTage, restProj, restUnten, tempoVS, vsTage } = saison;
      const hoch = planData.gesamt.ist + restProj;
      const offen = planData.gesamt.plan - planData.gesamt.ist;
      const stark = (phase ?? RULES.phasen[0])?.bis ?? null;
      const starkTage = restTage.filter((dd) => stark && dd <= stark.slice(8, 10));
      const lyStark = starkTage.reduce((a, dd) => a + VJ_DEZ[dd], 0), tageStark = starkTage.length;
      return {
        plan: r2(planData.gesamt.plan), ist: r2(planData.gesamt.ist), bis: until, offen: r2(offen),
        faktor: r4(tempo), faktorLetzte8: saison.tempo8 != null ? r4(saison.tempo8) : null, faktorSaisonTage: saison.saisonTage.length,
        hochrechnungLetzte8: saison.tempo8 != null ? r2(planData.gesamt.ist + lyRest * saison.tempo8) : null, noetigFaktor: lyRest > 0 ? r4(offen / lyRest) : null,
        hochrechnung: r2(hoch), hochrechnungUnten: r2(planData.gesamt.ist + restUnten),
        faktorSeitVersandschluss: tempoVS != null ? r4(tempoVS) : null, tageSeitVersandschluss: vsTage.length,
        starkBis: stark, noetigProTagStark: tageStark && lyRest ? r2((offen * lyStark / lyRest) / tageStark) : null,
        erwartetProTagStark: tageStark ? r2(lyStark * (tempoVS != null && phase?.keinHoch ? tempoVS : tempo) / tageStark) : null,
        moeglich: planData.gesamt.moeglich ?? null,
        gewinn: gewinnEcht,
        letzte8ProTag: r2(ty / 8), shopQuoteMtd: shopQuoteMtd == null ? null : r4(shopQuoteMtd),
        freiProTag: shopQuoteMtd == null ? null : r2(Math.max(0, (RULES.shopQuote - shopQuoteMtd)) * (ty / 8)),
      };
    })(),
    luecken: await (async () => {
      const sv: any = sevio ?? {};
      const done: Record<string, string> = JSON.parse((await env.KV.get(KV_LUECKE_DONE)) ?? "{}");
      return { massnahmen: ((LUECKEN as any).massnahmen ?? []).map((m: any) => {
        const a = sv.aufgaben?.[m.aufgabe_id] ?? null;
        return { ...m, status: a?.status ?? null, sevioTitel: a?.titel ?? null, erledigtAm: m.wirkt_ab ?? done[m.aufgabe_id] ?? null };
      }), sevioStand: sv.generatedAt ?? null };
    })(),
    plattformSchnitt: Object.fromEntries(Object.entries(platAvg).map(([k, v]) => [k, r4(v)])),
    toepfe: TOEPFE,
    anzeigen: adIds.map((id) => ({ id, link: adLink[id] ?? null, ausverkauft: !!adSoldOut[id], kategorie: adCat[id] ?? ALLGEMEIN, spend: r2((ins.levels.ad?.rows ?? []).find((a: any) => a.ad_id === id)?.spend ?? 0) })).sort((a, b) => b.spend - a.spend),
    linkFehler,
    lookupFehler: lookupFehler.slice(0, 20),
    hinweise,
    offen: [
      "Meta und Google (ohne Markensuche) – Affiliate, Pinterest, TikTok folgen.",
      "Google: Umsatz nach Googles eigener Zuordnung (nicht 7 Tage Klick), Google-Faktor 1,0 als Annahme.",
      "Lernphase neuer Produkte (4 Wochen, bis 40 %) noch nicht automatisch erkannt.",
      "Katalog-Anzeigen laufen über ihren Link (meist Allgemein), nicht über das Produktset.",
      "Plan/Ist-Ampel aus dem Sevio-Forecast folgt mit der Kategorie-Karte.",
      ...(SEV.live ? [] : ["Sevio-Kategorien als Stand vom " + SEV._stand + " hinterlegt – Live-Abruf aus Sevio wird eingerichtet."]),
    ],
  };
}

function sumAdsetBudget(rows: any[], campaignId: string): number | null {
  const b = rows.filter((r) => r.campaign_id === campaignId && r.in_current).reduce((a, r) => a + (r.daily_budget ?? 0), 0);
  return b > 0 ? b : null;
}
function nextAdjust(today: string): string {
  for (let i = 1; i <= 7; i++) { const d = shift(today, i); if (RULES.anpassungstage.includes(weekdayBerlin(d)) || RULES.phasen.some((f) => f.extraTage.includes(d))) return d; }
  return today;
}
const pct = (x: number) => (x * 100).toFixed(1).replace(".", ",") + " %";
const eur = (x: number) => Math.round(x).toLocaleString("de-DE") + " €";

/** Vorladen der Bestelltage ohne Meta (für den ersten Aufbau des Caches). */

/** Echter Umsatz (Can, 11.12.2026): netto + Versand − Retouren aus ShopifyQL, je Kategorie; Versand nach Umsatzanteil verteilt. */
/** Wahrer Umsatz je Tag (netto + Versand; Retouren sind in net_sales enthalten). */
async function tagesUmsatz(env: Env, von: string, bis: string): Promise<Record<string, number>> {
  const key = `steu:tag:v1:${von}:${bis}`;
  const c = await env.KV.get(key); if (c) return JSON.parse(c);
  const rows = await shopifyQlAll(env as any, `FROM sales SHOW net_sales, shipping_charges GROUP BY day SINCE ${von} UNTIL ${bis}`);
  const out: Record<string, number> = {};
  for (const r of rows) { const d = String(r.day ?? "").slice(0, 10); if (d) out[d] = (Number(r.net_sales) || 0) + (Number(r.shipping_charges) || 0); }
  await env.KV.put(key, JSON.stringify(out), { expirationTtl: 2 * 3600 });
  return out;
}

async function wahrerUmsatz(env: Env, von: string, bis: string): Promise<{ gesamt: number; kat: Record<string, number> }> {
  const key = `steu:wahr:v1:${von}:${bis}`;
  const c = await env.KV.get(key); if (c) return JSON.parse(c);
  const [prod, ship] = await Promise.all([
    shopifyQlAll(env as any, `FROM sales SHOW net_sales GROUP BY product_id, product_type SINCE ${von} UNTIL ${bis}`),
    shopifyQlAll(env as any, `FROM sales SHOW net_sales, shipping_charges SINCE ${von} UNTIL ${bis}`),
  ]);
  const net: Record<string, number> = {};
  for (const r of prod) { const k = katOfProductId(String(r.product_id ?? ""), r.product_type as string) ?? OHNE; net[k] = (net[k] ?? 0) + (Number(r.net_sales) || 0); }
  const shopNet = Number(ship[0]?.net_sales) || 0, versand = Number(ship[0]?.shipping_charges) || 0;
  const pos = Object.values(net).reduce((a, v) => a + Math.max(0, v), 0);
  const kat: Record<string, number> = {};
  for (const [k, v] of Object.entries(net)) kat[k] = v + (pos > 0 ? versand * Math.max(0, v) / pos : 0);
  const out = { gesamt: shopNet + versand, kat };
  await env.KV.put(key, JSON.stringify(out), { expirationTtl: 2 * 3600 });
  return out;
}

/** Vorschau der nächsten Monate (Can, 14.12.2026): Sevio-Plan je Kategorie (Bestand/Neuheiten) gegen echten Umsatz im selben Monat des Vorjahres. */
async function vorschau(env: Env, sevio: SevioExport, today: string, erlaubt: Record<string, number>, n = 3): Promise<any> {
  const y0 = Number(today.slice(0, 4)), m0 = Number(today.slice(5, 7));
  const monate: { jahr: number; monat: number; key: string }[] = [];
  for (let i = 1; i <= n; i++) { const t = m0 - 1 + i; const jahr = y0 + Math.floor(t / 12), monat = (t % 12) + 1; monate.push({ jahr, monat, key: `${jahr}-${String(monat).padStart(2, "0")}` }); }
  const zeilen: Record<string, { kategorie: string; plan: number[]; neu: number[]; vj: (number | null)[]; erlaubt: number | null }> = {};
  const z = (k: string) => (zeilen[k] ??= { kategorie: k, plan: monate.map(() => 0), neu: monate.map(() => 0), vj: monate.map(() => null), erlaubt: erlaubt[k] ?? null });
  const moeglichGes: number[] = monate.map(() => 0), planGes: (number | null)[] = monate.map(() => null);
  monate.forEach((mm, i) => { for (const f of sevio.forecast) if (f.jahr === mm.jahr && f.monat === mm.monat) { const r = z(topf(f.kategorie) ?? f.kategorie); r.plan[i] += f.bestand + f.neu; r.neu[i] += f.neu; moeglichGes[i] += f.bestand + f.neu; } });
  // Ziel = Sandys Umsatzplan, nach Forecast-Anteil auf die Kategorien verteilt (Can, 14.12.2026)
  for (const r of Object.values(zeilen)) (r as any).moeglich = [...r.plan];
  monate.forEach((mm, i) => { const pm = planMonat(sevio, mm.key); if (!pm || moeglichGes[i] <= 0) return; planGes[i] = pm.umsatz; const f = pm.umsatz / moeglichGes[i]; for (const r of Object.values(zeilen)) { r.plan[i] *= f; r.neu[i] *= f; } });
  const vjGes: (number | null)[] = [];
  for (let i = 0; i < monate.length; i++) {
    const mm = monate[i], vy = mm.jahr - 1, von = `${vy}-${String(mm.monat).padStart(2, "0")}-01`;
    const bis = `${vy}-${String(mm.monat).padStart(2, "0")}-${String(new Date(Date.UTC(vy, mm.monat, 0)).getUTCDate()).padStart(2, "0")}`;
    try { const w = await wahrerUmsatz(env, von, bis); vjGes.push(r2(w.gesamt)); for (const [k, v] of Object.entries(w.kat)) if (k !== OHNE || v > 0) z(k).vj[i] = r2(v); } catch { vjGes.push(null); }
  }
  const liste = Object.values(zeilen).filter((r) => r.plan.some((v) => v > 0)).map((r) => ({ ...r, plan: r.plan.map(r2), neu: r.neu.map(r2), moeglich: ((r as any).moeglich ?? []).map(r2) })).sort((a, b) => b.plan.reduce((x, y) => x + y, 0) - a.plan.reduce((x, y) => x + y, 0));
  return { monate: monate.map((m) => m.key), zeilen: liste, moeglich: moeglichGes.map(r2), gewinnPlan: monate.map((mm) => { const pm = planMonat(sevio, mm.key); return pm ? r2(gewinnNachPlan(pm, pm.umsatz, null)) : null; }), summe: { plan: monate.map((_, i) => planGes[i] ?? r2(liste.reduce((a, r) => a + r.plan[i], 0))), neu: monate.map((_, i) => r2(liste.reduce((a, r) => a + r.neu[i], 0))), vj: vjGes } };
}

/** Sandys Umsatzplan (Sevio pnl_values) je Monat – das Ziel. Kommt aus dem Export, sobald er „plan“ liefert, sonst aus pnl-plan.json (Can, 14.12.2026). */
function planMonat(sevio: SevioExport | null, key: string): { umsatz: number; waren: number; prozent: Record<string, number>; fix: Record<string, number> } | null {
  const [y, m] = key.split("-").map(Number);
  const ex = (sevio as any)?.plan?.find?.((p: any) => p.jahr === y && p.monat === m && !p.kategorie);
  const loc = (PNL as any).monate?.[key] ?? null;
  if (ex && Number(ex.umsatz) > 0) return { ...(loc ?? { waren: 0, prozent: {}, fix: {} }), umsatz: Number(ex.umsatz) };
  return loc;
}
/** Freigegebene Influencer-Provisionen direkt aus GoAffPro (Can, 03.12.2026: nur „approved“ zählt).
 *  Die Tageswerte im alten Dashboard werden beim ersten Abruf eingefroren, solange die Bestellungen noch „new“ sind –
 *  darum hier immer den ganzen Zeitraum frisch abfragen (23.12.2026). 2 h Cache. */
async function ifmGoaffpro(env: Env, since: string, until: string): Promise<{ freigegeben: number; offen: number } | null> {
  const at = String(env.GOAFFPRO_ACCESS_TOKEN ?? ""), pt = String(env.GOAFFPRO_PUBLIC_TOKEN ?? "");
  if (!at || !pt) return null;
  const key = `steu:ifm:v1:${since}:${until}`; const c = await env.KV.get(key); if (c) return JSON.parse(c);
  let freigegeben = 0, offen = 0, off = 0;
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`https://api.goaffpro.com/v1/admin/orders?fields=commission,status&limit=1000&offset=${off}&created_at_min=${since}&created_at_max=${shift(until, 1)}`,
      { headers: { "X-GOAFFPRO-ACCESS-TOKEN": at, "X-GOAFFPRO-PUBLIC-TOKEN": pt, accept: "application/json" } });
    if (!r.ok) throw new Error(`GoAffPro HTTP ${r.status}`);
    const orders: any[] = ((await r.json()) as any).orders ?? [];
    for (const o of orders) { if (o.status === "approved") freigegeben += Number(o.commission) || 0; else if (o.status === "new" || o.status === "pending") offen += Number(o.commission) || 0; }
    if (orders.length < 1000) break; off += 1000;
  }
  const out = { freigegeben: r2(freigegeben), offen: r2(offen) };
  await env.KV.put(key, JSON.stringify(out), { expirationTtl: 7200 });
  return out;
}
/** Gewinn nach Plan-Kostensätzen: Umsatz − Ware − variable Kosten (ohne Werbung) − Werbung − Fixkosten. */
function gewinnNachPlan(pm: { umsatz: number; waren: number; prozent: Record<string, number>; fix: Record<string, number> }, umsatz: number, werbung: number | null): number {
  const pr = pm.prozent ?? {}, werbeKeys = ["meta_ads", "google_ads", "tiktok_ads", "ifm_provision"];
  const varPct = Object.entries(pr).filter(([k]) => !werbeKeys.includes(k)).reduce((a, [, v]) => a + Number(v), 0) / 100;
  const werbePct = werbeKeys.reduce((a, k) => a + Number(pr[k] ?? 0), 0) / 100;
  const ware = pm.umsatz > 0 ? pm.waren / pm.umsatz * umsatz : 0;
  return umsatz - ware - umsatz * varPct - (werbung ?? umsatz * werbePct) - Object.values(pm.fix ?? {}).reduce((a, v) => a + Number(v), 0);
}
// ------------------------------------------------- Plan / Ist je Kategorie (laufender Monat)
async function planIst(env: Env, sevio: SevioExport, today: string): Promise<any> {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const monthStart = today.slice(0, 8) + "01";
  const yesterday = shift(today, -1);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const elapsed = yesterday >= monthStart ? Number(yesterday.slice(8, 10)) : 0;
  const plan: Record<string, number> = {};
  for (const f of sevio.forecast) if (f.jahr === y && f.monat === m) {
    const k = topf(f.kategorie) ?? f.kategorie;
    plan[k] = (plan[k] ?? 0) + f.bestand + f.neu;
  }
  const ist: Record<string, number> = {};
  if (elapsed > 0) {
    const r = await loadProductOrders(env, monthStart, yesterday, today, 2);
    for (const o of r.orders) for (const l of o.lines) if (l.net > 0) {
      const k = katOfProductId(l.productId) ?? OHNE;
      ist[k] = (ist[k] ?? 0) + l.net;
    }
  }
  // plan[] ist bisher der Waren-Forecast (mit Ware möglich); Ziel = Sandys Umsatzplan, verteilt nach Forecast-Anteil
  const moeglich: Record<string, number> = { ...plan };
  const fSum = Object.values(moeglich).reduce((a, v) => a + v, 0);
  const pm = planMonat(sevio, `${y}-${String(m).padStart(2, "0")}`);
  if (pm && fSum > 0) for (const k of Object.keys(plan)) plan[k] = pm.umsatz * moeglich[k] / fSum;
  const kats = [...new Set([...Object.keys(plan), ...Object.keys(ist)])];
  const rows = kats.map((k) => {
    const p = plan[k] ?? 0, i = ist[k] ?? 0;
    const hoch = elapsed > 0 ? i / elapsed * daysInMonth : 0;
    const quote = p > 0 ? hoch / p : null;
    const ampel = quote == null ? null : quote >= RULES.planGruen ? "gruen" : quote >= RULES.planGelb ? "gelb" : "rot";
    return { kategorie: k, plan: r2(p), moeglich: r2(moeglich[k] ?? 0), ist: r2(i), hochrechnung: r2(hoch), erreichung: quote == null ? null : r4(quote), ampel };
  }).sort((a, b) => b.plan - a.plan);
  const sum = (f: (x: any) => number) => r2(rows.reduce((a, x) => a + f(x), 0));
  const tp = sum((x) => x.plan), th = sum((x) => x.hochrechnung);
  return {
    monat: `${y}-${String(m).padStart(2, "0")}`, tageVergangen: elapsed, tageImMonat: daysInMonth, sevioStand: sevio.generatedAt,
    gesamt: { plan: pm ? r2(pm.umsatz) : tp, moeglich: r2(fSum), ist: sum((x) => x.ist), hochrechnung: th, erreichung: tp > 0 ? r4(th / tp) : null },
    kategorien: rows,
    hinweis: "Plan = Sevio-Forecast (Stück × Forecast-Preis, netto). Ist = Shopify netto. Hochrechnung linear auf Monatsende.",
  };
}

export async function fillOrders(env: Env, now = Date.now()): Promise<{ missingDays: string[] }> {
  const today = berlinToday(now);
  const until = shift(today, -1);
  const r = await loadProductOrders(env, shift(until, -27), until, today, 6);
  return { missingDays: r.missingDays };
}

// ---------------------------------------------------------------- Route
/** Vorschau eigenständig (ohne Meta), damit sie auch bei Meta-Störungen sichtbar ist. */
export async function vorschauEndpoint(env: Env): Promise<any> {
  const sevio = await useSevio(env); if (!sevio) return null;
  const steu = JSON.parse((await env.KV.get(KV_RESULT)) ?? "null");
  const erlaubt: Record<string, number> = {}; for (const k of steu?.kategorien ?? []) erlaubt[k.name] = k.erlaubt;
  return vorschau(env, sevio, berlinToday(Date.now()), erlaubt);
}
export async function readSteuerung(env: Env): Promise<string | null> {
  return env.KV.get(KV_RESULT);
}
export async function storeSteuerung(env: Env, get: Fetcher, now = Date.now()): Promise<any> {
  const result = await computeSteuerung(env, get, now);
  await env.KV.put(KV_RESULT, JSON.stringify(result));
  return result;
}

/** Umsatz- und Werbeanteil je Kategorie für einen beliebigen Zeitraum (z. B. Vormonat) – Analyse, nicht Steuerung. */
export async function anteile(env: Env, get: Fetcher, since: string, until: string): Promise<any> {
  await useSevio(env);
  const umsatz: Record<string, number> = {};
  const rows = await shopifyQlAll(env as unknown as ShopifyEnv, `FROM sales SHOW net_sales GROUP BY product_id, product_type SINCE ${since} UNTIL ${until}`);
  for (const r of rows as any[]) { const k = katOfProductId(String(r.product_id ?? ""), r.product_type) ?? OHNE; umsatz[k] = (umsatz[k] ?? 0) + (Number(r.net_sales) || 0); }
  const spend: Record<string, { meta: number; google: number }> = {};
  const add = (k: string, ch: "meta" | "google", v: number) => { (spend[k] ??= { meta: 0, google: 0 })[ch] += v; };
  const im = await get(`/meta/insights.json?since=${since}&until=${until}&level=ad`);
  const ads: any[] = (im?.levels?.ad?.rows ?? []).filter((a: any) => a.spend > 0 && a.ad_id);
  const map: Record<string, string> = JSON.parse((await env.KV.get(KV_LINKMAP)) ?? "{}");
  lookupFehler = []; failedThisRun.clear(); lookupBudget = 40;
  const links = await fetchAdLinks(env, ads.map((a) => a.ad_id), 10);
  for (const a of ads) add(await categoryOfLink(env, links[a.ad_id] ?? null, map), "meta", a.spend);
  if (googleConfigured(env)) {
    const g = await loadGoogle(env, since, until, since, since);
    for (const c of g.campaigns) {
      if (!c.name || RULES.googleMarkeRegex.test(c.name) || c.spend <= 0) continue;
      const sh: Record<string, number> = {}; let z = 0;
      for (const p of g.products) if (p.campaignId === c.id) { const k = katOfProductId(p.productId) ?? ALLGEMEIN; sh[k] = (sh[k] ?? 0) + p.spend; z += p.spend; }
      if (z <= 0) add(ALLGEMEIN, "google", c.spend); else for (const [k, v] of Object.entries(sh)) add(k, "google", c.spend * v / z);
    }
  }
  lookupBudget = Infinity;
  await env.KV.put(KV_LINKMAP, JSON.stringify(map), { expirationTtl: LINK_TTL });
  const tu = Object.values(umsatz).reduce((a, b) => a + b, 0), ts = Object.values(spend).reduce((a, b) => a + b.meta + b.google, 0);
  const names = [...new Set([...Object.keys(umsatz), ...Object.keys(spend)])];
  return { since, until, umsatzGesamt: r2(tu), spendGesamt: r2(ts), kategorien: names.map((n) => { const u = umsatz[n] ?? 0, s = spend[n] ?? { meta: 0, google: 0 }, sp = s.meta + s.google; return { kategorie: n, umsatz: r2(u), umsatzAnteil: tu ? r4(u / tu) : null, meta: r2(s.meta), google: r2(s.google), spendAnteil: ts ? r4(sp / ts) : null, quote: u ? r4(sp / u) : null }; }).sort((a, b) => b.umsatz - a.umsatz) };
}
