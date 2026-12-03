/**
 * Hebel-Check: Rohdaten aus Klaviyo und dem Influencer-Dashboard (INFLIO) sammeln.
 * Läuft in einem eigenen nächtlichen Zeitplan, damit das Abruf-Kontingent reicht.
 * Ergebnisse liegen in KV; die Steuerung ordnet sie beim Rechnen den Sevio-Kategorien zu.
 */
type Env = { KV: KVNamespace; [k: string]: unknown };

const KL_BASE = "https://a.klaviyo.com/api";
const KL_REVISION = "2025-10-15";
export const KV_KLAVIYO = "steu:kl:v2";
export const KV_INFLUENCER = "steu:infl:v1";
const INFLIO_URL = "https://ifm7o.lovable.app/api/public/marketing-export"; // Endpunkt in der INFLIO-App (live nach Veröffentlichung)
const MAX_TEMPLATES_PER_RUN = 20;

export interface KlCampaign { id: string; name: string; sendTime: string | null; links: string[] | null }
export interface KlFlow { id: string; name: string; status: string; trigger: string | null; links: string[] | null; checkedAt: string | null }
export interface KlStore { updatedAt: string; campaigns: KlCampaign[]; flows: KlFlow[]; fehler: string[] }

function linksIn(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?7oclock\.de\/[^\s"'<>)]+/gi)) out.add(m[0].split("?")[0].replace(/&amp;$/, ""));
  return [...out].slice(0, 40);
}

async function kl(env: Env, path: string): Promise<any> {
  const r = await fetch(path.startsWith("http") ? path : KL_BASE + path, {
    headers: { authorization: `Klaviyo-API-Key ${String(env.KLAVIYO_KEY)}`, revision: KL_REVISION, accept: "application/vnd.api+json" },
  });
  if (!r.ok) throw new Error(`Klaviyo ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}

async function templateLinks(env: Env, rel: string): Promise<string[]> {
  const j = await kl(env, rel);
  const html = String(j?.data?.attributes?.html ?? "");
  return linksIn(html);
}

export async function refreshKlaviyo(env: Env, now = Date.now()): Promise<{ ok: boolean; info: string }> {
  if (!env.KLAVIYO_KEY) return { ok: false, info: "KLAVIYO_KEY fehlt" };
  const prev: KlStore = JSON.parse((await env.KV.get(KV_KLAVIYO)) ?? '{"campaigns":[],"flows":[],"fehler":[]}');
  const fehler: string[] = [];
  let budget = MAX_TEMPLATES_PER_RUN;

  // Kampagnen der letzten 90 Tage (E-Mail, gesendet)
  const known = new Map(prev.campaigns.map((c) => [c.id, c]));
  const campaigns: KlCampaign[] = [];
  try {
    const since = new Date(now - 90 * 86400000).toISOString().slice(0, 19) + "Z";
    let url: string | null = `/campaigns?filter=${encodeURIComponent(`and(equals(messages.channel,'email'),equals(status,'Sent'),greater-or-equal(scheduled_at,${since}))`)}&include=campaign-messages`;
    let pages = 0;
    while (url && pages < 5) {
      const j = await kl(env, url); pages++;
      for (const c of j.data ?? []) {
        const old = known.get(c.id);
        const msgId = c.relationships?.["campaign-messages"]?.data?.[0]?.id ?? null;
        let links = old?.links ?? null;
        if (!links && msgId && budget > 0) {
          budget--;
          try { links = await templateLinks(env, `/campaign-messages/${msgId}/template?fields[template]=html`); }
          catch (e) { fehler.push("Kampagne " + String(c.attributes?.name ?? c.id).slice(0, 40) + ": " + String((e as Error).message).slice(0, 80)); }
        }
        campaigns.push({ id: c.id, name: String(c.attributes?.name ?? ""), sendTime: c.attributes?.send_time ?? c.attributes?.scheduled_at ?? null, links });
      }
      url = j.links?.next ?? null;
    }
  } catch (e) { fehler.push("Kampagnen: " + String((e as Error).message).slice(0, 120)); campaigns.push(...prev.campaigns); }

  // Aktive Flows (Vorlagen-IDs stehen in der Flow-Definition); Links höchstens wöchentlich neu prüfen
  const knownFlows = new Map(prev.flows.map((f) => [f.id, f]));
  const flows: KlFlow[] = [];
  try {
    let url: string | null = `/flows?filter=${encodeURIComponent("equals(status,'live')")}&include=flow-actions&fields[flow-action]=definition&fields[flow]=name,status,trigger_type&page[size]=50`;
    const actions = new Map<string, any>();
    const raw: any[] = [];
    let pages = 0;
    while (url && pages < 3) {
      const j = await kl(env, url); pages++;
      raw.push(...(j.data ?? []));
      for (const inc of j.included ?? []) if (inc.type === "flow-action") actions.set(inc.id, inc);
      url = j.links?.next ?? null;
    }
    for (const f of raw) {
      const old = knownFlows.get(f.id);
      let links = old?.links ?? null, checkedAt = old?.checkedAt ?? null;
      const stale = !checkedAt || now - Date.parse(checkedAt) > 7 * 86400000 || !(links ?? []).length && !checkedAt;
      if (stale && budget > 0) {
        const tids = new Set<string>();
        for (const ref of f.relationships?.["flow-actions"]?.data ?? []) {
          const d = actions.get(ref.id)?.attributes?.definition;
          if (d?.type === "send-email" && d?.data?.message?.template_id) tids.add(d.data.message.template_id);
        }
        const found = new Set<string>();
        let ok = true;
        for (const tid of [...tids].slice(0, 4)) {
          if (budget <= 0) { ok = false; break; }
          budget--;
          try { for (const l of await templateLinks(env, `/templates/${tid}?fields[template]=html`)) found.add(l); }
          catch (e) { ok = false; fehler.push("Flow " + String(f.attributes?.name ?? f.id).slice(0, 40) + ": " + String((e as Error).message).slice(0, 80)); }
        }
        if (ok) { links = [...found]; checkedAt = new Date(now).toISOString(); }
      }
      flows.push({ id: f.id, name: String(f.attributes?.name ?? ""), status: String(f.attributes?.status ?? ""), trigger: f.attributes?.trigger_type ?? null, links, checkedAt });
    }
  } catch (e) { fehler.push("Flows: " + String((e as Error).message).slice(0, 120)); flows.push(...prev.flows); }

  const store: KlStore = { updatedAt: new Date(now).toISOString(), campaigns, flows, fehler: fehler.slice(0, 10) };
  await env.KV.put(KV_KLAVIYO, JSON.stringify(store), { expirationTtl: 30 * 86400 });
  const offen = campaigns.filter((c) => !c.links).length + flows.filter((f) => !f.links).length;
  return { ok: fehler.length === 0, info: `${campaigns.length} Kampagnen, ${flows.length} Flows, ${offen} noch ohne Links${fehler.length ? ", " + fehler.length + " Fehler" : ""}` };
}

export interface InflStore {
  generatedAt: string;
  influencers: { id: string; status: string | null; relationship_status: string | null; instagram_followers: number | null; tiktok_followers: number | null }[];
  packages: { id: string; influencer_id: string; product: string | null; sent_date: string | null; shopify_order_number: string | null; cost_eur: number | null; retail_value_eur: number | null }[];
  stories: { id: string; influencer_id: string; posted_at: string | null; platform: string | null; views: number | null; revenue_eur: number | null; media_type: string | null }[];
}

export async function refreshInfluencer(env: Env): Promise<{ ok: boolean; info: string }> {
  const key = String(env.INFLUENCER_EXPORT_KEY ?? "");
  if (!key) return { ok: false, info: "INFLUENCER_EXPORT_KEY fehlt" };
  try {
    const r = await fetch(INFLIO_URL, { headers: { "x-export-key": key } });
    if (!r.ok) return { ok: false, info: `INFLIO HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` };
    const j = (await r.json()) as InflStore;
    if (!Array.isArray(j?.packages)) return { ok: false, info: "INFLIO-Antwort unvollständig" };
    await env.KV.put(KV_INFLUENCER, JSON.stringify(j), { expirationTtl: 14 * 86400 });
    return { ok: true, info: `${j.influencers?.length ?? 0} Influencer, ${j.packages.length} Pakete, ${j.stories?.length ?? 0} Stories` };
  } catch (e) { return { ok: false, info: String((e as Error)?.message ?? e).slice(0, 120) }; }
}

export async function refreshHebelQuellen(env: Env): Promise<{ klaviyo: unknown; influencer: unknown }> {
  const [klaviyo, influencer] = [await refreshKlaviyo(env), await refreshInfluencer(env)];
  return { klaviyo, influencer };
}

/**
 * Hebel je Kategorie. `catOfLink` und `catOfProduct` kommen aus der Steuerung (Sevio-Zuordnung).
 */
export async function buildHebel(env: Env, opts: {
  today: string;
  kategorien: string[];
  catOfLink: (url: string) => Promise<string>;
  catOfProduct: (productId: string) => string | null;
  orderProducts: Map<string, string[]>; // Bestellnummer (ohne #) → Produkt-IDs
  metaFormate: Record<string, { video: number; image: number; carousel: number }>;
  spend: Record<string, { meta: number; google: number }>;
}): Promise<{ quellen: Record<string, string>; kategorien: Record<string, any> }> {
  const quellen: Record<string, string> = {};
  const res: Record<string, any> = {};
  for (const k of opts.kategorien) res[k] = {
    meta: { aktiv: (opts.spend[k]?.meta ?? 0) > 0, spend14: Math.round(opts.spend[k]?.meta ?? 0), formate: opts.metaFormate[k] ?? { video: 0, image: 0, carousel: 0 } },
    google: { aktiv: (opts.spend[k]?.google ?? 0) > 0, spend14: Math.round(opts.spend[k]?.google ?? 0) },
    pinterest: null, tiktok: null,
    klaviyo: { letzteKampagne: null as string | null, kampagnen30: 0, flows: [] as string[] },
    influencer: { pakete30: 0, warenwert30: 0, letztesPaket: null as string | null },
  };
  const daysAgo = (iso: string | null) => (iso ? Math.floor((Date.parse(opts.today) - Date.parse(iso.slice(0, 10))) / 86400000) : 9999);

  // Klaviyo
  const klRaw = await env.KV.get(KV_KLAVIYO);
  if (klRaw) {
    const kl = JSON.parse(klRaw) as KlStore;
    const mitLinks = kl.flows.filter((f) => (f.links ?? []).length).length;
    quellen.klaviyo = `Stand ${kl.updatedAt.slice(0, 10)}, ${kl.campaigns.length} Kampagnen (90 T), ${kl.flows.length} aktive Flows (${mitLinks} mit Shop-Links)`;
    for (const c of kl.campaigns) {
      const cats = new Set<string>();
      for (const l of c.links ?? []) cats.add(await opts.catOfLink(l));
      for (const k of cats) if (res[k]) {
        const r = res[k].klaviyo;
        if (!r.letzteKampagne || (c.sendTime ?? "") > r.letzteKampagne) r.letzteKampagne = c.sendTime;
        if (daysAgo(c.sendTime) <= 30) r.kampagnen30++;
      }
    }
    // Allgemeine Lebenszyklus-Flows (Browse-/Warenkorb-Abbruch, Welcome, Post-Purchase, Winback, Bewertungen) gelten für alle Kategorien
    // und zählen nicht als Kategorie-Flow – sonst bekommen die Kategorien mit den meisten Produktlinks im Template fälschlich ein ✓.
    const ALLGEMEINER_FLOW = /browse|abbruch|warenkorb|checkout|welcome|willkommen|post-purchase|winback|bewertung|foto-dank|review|geburtstag/i;
    for (const f of kl.flows) {
      if (ALLGEMEINER_FLOW.test(f.name)) continue;
      const cats = new Set<string>();
      for (const l of f.links ?? []) cats.add(await opts.catOfLink(l));
      for (const k of cats) if (res[k] && !res[k].klaviyo.flows.includes(f.name)) res[k].klaviyo.flows.push(f.name);
    }
  } else quellen.klaviyo = "noch keine Daten";

  // Influencer: Paket → Bestellung → Produkte → Sevio-Kategorie
  const inRaw = await env.KV.get(KV_INFLUENCER);
  if (inRaw) {
    const inf = JSON.parse(inRaw) as InflStore;
    quellen.influencer = "Stand " + String(inf.generatedAt ?? "").slice(0, 10);
    let ohneBestellung = 0;
    for (const p of inf.packages) {
      if (daysAgo(p.sent_date) > 30) continue;
      const nr = String(p.shopify_order_number ?? "").replace(/\D/g, "");
      const prods = nr ? opts.orderProducts.get(nr) : undefined;
      if (!prods?.length) { ohneBestellung++; continue; }
      const cats = new Set(prods.map((id) => opts.catOfProduct(id)).filter(Boolean) as string[]);
      for (const k of cats) if (res[k]) {
        const r = res[k].influencer;
        r.pakete30++; r.warenwert30 += (Number(p.retail_value_eur) || 0) / cats.size;
        if (!r.letztesPaket || (p.sent_date ?? "") > r.letztesPaket) r.letztesPaket = p.sent_date;
      }
    }
    if (ohneBestellung) quellen.influencerHinweis = `${ohneBestellung} Pakete der letzten 30 Tage ohne zuordenbare Bestellung`;
  } else quellen.influencer = "noch keine Daten";

  // Ungenutzte Hebel
  for (const [k, r] of Object.entries(res)) {
    const offen: string[] = [];
    if (!r.meta.aktiv) offen.push("keine Meta-Anzeigen");
    else if (!r.meta.formate.video) offen.push("keine Video-/UGC-Anzeigen bei Meta");
    if (!r.google.aktiv) offen.push("kein Google");
    if (klRaw && daysAgo(r.klaviyo.letzteKampagne) > 30) offen.push(r.klaviyo.letzteKampagne ? `letzte Klaviyo-Kampagne vor ${daysAgo(r.klaviyo.letzteKampagne)} Tagen` : "keine Klaviyo-Kampagne in 90 Tagen");
    if (klRaw && !r.klaviyo.flows.length) offen.push("kein Klaviyo-Flow mit Link auf die Kategorie");
    if (inRaw && !r.influencer.pakete30) offen.push("keine Influencer-Pakete in 30 Tagen");
    r.offen = offen;
    r.influencer.warenwert30 = Math.round(r.influencer.warenwert30);
  }
  return { quellen, kategorien: res };
}
