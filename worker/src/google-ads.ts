/**
 * Google Ads für die Steuerung. Nutzt dieselben Zugangsdaten wie das alte Dashboard
 * (GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN/DEV_TOKEN/CUSTOMER_ID/LOGIN_CUSTOMER_ID) und
 * dieselbe versionssichere Abfrage (gemerkte API-Version in KV "gads_ver").
 */
type Env = { KV: KVNamespace; [k: string]: unknown };

const VERSIONS = ["v31", "v30", "v29", "v28", "v27", "v26", "v25", "v24", "v23"];

export function googleConfigured(env: Env): boolean {
  return !!(env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_DEV_TOKEN && env.GOOGLE_CUSTOMER_ID && env.GOOGLE_CLIENT_ID);
}

async function accessToken(env: Env): Promise<string> {
  const body = new URLSearchParams({
    client_id: String(env.GOOGLE_CLIENT_ID), client_secret: String(env.GOOGLE_CLIENT_SECRET ?? ""),
    refresh_token: String(env.GOOGLE_REFRESH_TOKEN), grant_type: "refresh_token",
  });
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const j: any = await r.json();
  if (!j.access_token) throw new Error("Google-Anmeldung fehlgeschlagen");
  return j.access_token;
}

export class GoogleAds {
  private token: string | null = null;
  constructor(private env: Env) {}

  async query(gaql: string): Promise<any[]> {
    this.token ??= await accessToken(this.env);
    const cid = String(this.env.GOOGLE_CUSTOMER_ID).replace(/-/g, "");
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, "developer-token": String(this.env.GOOGLE_DEV_TOKEN), "content-type": "application/json" };
    if (this.env.GOOGLE_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(this.env.GOOGLE_LOGIN_CUSTOMER_ID).replace(/-/g, "");
    const known = (await this.env.KV.get("gads_ver")) ?? "";
    const list = known ? [known, ...VERSIONS.filter((v) => v !== known)] : VERSIONS;
    let last = "";
    for (const v of list) {
      const resp = await fetch(`https://googleads.googleapis.com/${v}/customers/${cid}/googleAds:searchStream`, { method: "POST", headers, body: JSON.stringify({ query: gaql }) });
      if (resp.status === 404) { last = `404 ${v}`; continue; }
      const arr: any = await resp.json();
      const err = arr?.error ?? (Array.isArray(arr) ? arr[0]?.error : null);
      if (err) {
        const msg = JSON.stringify(arr);
        if (/UNSUPPORTED_VERSION|deprecated|is not found|NOT_FOUND/i.test(msg)) { last = `unsupported ${v}`; continue; }
        const detail = (err.details ?? []).flatMap((d: any) => (d.errors ?? []).map((e: any) => e.message)).join(" | ");
        throw new Error(`Google Ads (${v}): ${detail || msg.slice(0, 300)}`);
      }
      if (v !== known) await this.env.KV.put("gads_ver", v, { expirationTtl: 7 * 86400 });
      return (Array.isArray(arr) ? arr : [arr]).flatMap((c: any) => c.results ?? []);
    }
    throw new Error("Google Ads: keine unterstützte API-Version (" + last + ")");
  }
}

/** Schreiben (Can, 02.01.2027): Budget setzen und pausieren aus der Steuerung. */
export async function googleMutate(env: Env, resource: "campaignBudgets" | "campaigns", operations: any[], validateOnly = false): Promise<any> {
  const token = await accessToken(env);
  const cid = String(env.GOOGLE_CUSTOMER_ID).replace(/-/g, "");
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "developer-token": String(env.GOOGLE_DEV_TOKEN), "content-type": "application/json" };
  if (env.GOOGLE_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(env.GOOGLE_LOGIN_CUSTOMER_ID).replace(/-/g, "");
  const v = (await env.KV.get("gads_ver")) ?? VERSIONS[0];
  const r = await fetch(`https://googleads.googleapis.com/${v}/customers/${cid}/${resource}:mutate`, { method: "POST", headers, body: JSON.stringify({ operations, validateOnly }) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) {
    const detail = (j?.error?.details ?? []).flatMap((d: any) => (d.errors ?? []).map((e: any) => e.message)).join(" | ");
    throw new Error(`Google Ads: ${detail || j?.error?.message || r.status}`);
  }
  return j;
}
export async function googleKampagne(env: Env, campaignId: string): Promise<{ status: string; budgetRes: string; budget: number; geteilt: boolean } | null> {
  const id = campaignId.replace(/\D/g, "");
  const rows = await new GoogleAds(env).query(`SELECT campaign.id, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.reference_count FROM campaign WHERE campaign.id = ${id}`);
  const r = rows[0]; if (!r) return null;
  return { status: r.campaign?.status ?? "", budgetRes: r.campaignBudget?.resourceName ?? "", budget: micros(r.campaignBudget?.amountMicros), geteilt: !!r.campaignBudget?.explicitlyShared && Number(r.campaignBudget?.referenceCount) > 1 };
}
export async function googleBudgetSetzen(env: Env, budgetRes: string, eur: number): Promise<void> {
  await googleMutate(env, "campaignBudgets", [{ update: { resourceName: budgetRes, amountMicros: String(Math.round(eur * 100) * 10000) }, updateMask: "amount_micros" }]);
}
export async function googlePausieren(env: Env, campaignId: string): Promise<void> {
  const cid = String(env.GOOGLE_CUSTOMER_ID).replace(/-/g, "");
  await googleMutate(env, "campaigns", [{ update: { resourceName: `customers/${cid}/campaigns/${campaignId.replace(/\D/g, "")}`, status: "PAUSED" }, updateMask: "status" }]);
}

export interface GCampaign {
  id: string; name: string; status: string; typ: string; start: string | null; budgetTag: number | null;
  spend: number; conversions: number; value: number;
  spendVor: number; valueVor: number;
}
export interface GProduct { campaignId: string; productId: string; spend: number; value: number }
export interface GLanding { campaignId: string; url: string; spend: number }

const micros = (x: any) => (Number(x) || 0) / 1e6;

export async function loadGoogle(env: Env, since: string, until: string, vorSince: string, vorUntil: string): Promise<{
  campaigns: GCampaign[]; products: GProduct[]; landings: GLanding[]; lastChange: Record<string, string>; fehler: string[];
}> {
  const g = new GoogleAds(env);
  const fehler: string[] = [];
  const byId: Record<string, GCampaign> = {};
  const rows = await g.query(`SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign_budget.amount_micros, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}'`);
  for (const r of rows) {
    const id = String(r.campaign?.id ?? "");
    const c = (byId[id] ??= { id, name: r.campaign?.name ?? "", status: r.campaign?.status ?? "", typ: r.campaign?.advertisingChannelType ?? "", start: r.campaign?.startDate ?? null, budgetTag: r.campaignBudget?.amountMicros ? micros(r.campaignBudget.amountMicros) : null, spend: 0, conversions: 0, value: 0, spendVor: 0, valueVor: 0 });
    c.spend += micros(r.metrics?.costMicros); c.conversions += Number(r.metrics?.conversions) || 0; c.value += Number(r.metrics?.conversionsValue) || 0;
  }
  try {
    const st = await g.query(`SELECT campaign.id, campaign.start_date_time FROM campaign WHERE campaign.status != 'REMOVED'`);
    for (const r of st) { const c = byId[String(r.campaign?.id ?? "")]; if (c && r.campaign?.startDateTime) c.start = String(r.campaign.startDateTime).slice(0, 10); }
  } catch (e) {
    try {
      const st = await g.query(`SELECT campaign.id, campaign.start_date FROM campaign WHERE campaign.status != 'REMOVED'`);
      for (const r of st) { const c = byId[String(r.campaign?.id ?? "")]; if (c && r.campaign?.startDate) c.start = String(r.campaign.startDate); }
    } catch (e2) { fehler.push("Startdatum: " + String((e2 as Error).message).slice(0, 120)); }
  }
  try {
    const prev = await g.query(`SELECT campaign.id, metrics.cost_micros, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${vorSince}' AND '${vorUntil}'`);
    for (const r of prev) {
      const c = byId[String(r.campaign?.id ?? "")];
      if (c) { c.spendVor += micros(r.metrics?.costMicros); c.valueVor += Number(r.metrics?.conversionsValue) || 0; }
      else {
        const id = String(r.campaign?.id ?? "");
        byId[id] = { id, name: "", status: "", typ: "", start: null, budgetTag: null, spend: 0, conversions: 0, value: 0, spendVor: micros(r.metrics?.costMicros), valueVor: Number(r.metrics?.conversionsValue) || 0 };
      }
    }
  } catch (e) { fehler.push("Vorperiode: " + String((e as Error).message).slice(0, 120)); }

  const products: GProduct[] = [];
  try {
    const pr = await g.query(`SELECT campaign.id, segments.product_item_id, metrics.cost_micros, metrics.conversions_value FROM shopping_performance_view WHERE segments.date BETWEEN '${since}' AND '${until}'`);
    for (const r of pr) {
      const m = /shopify_[a-z]{2}_(\d+)_/i.exec(String(r.segments?.productItemId ?? ""));
      if (!m) continue;
      products.push({ campaignId: String(r.campaign?.id ?? ""), productId: m[1], spend: micros(r.metrics?.costMicros), value: Number(r.metrics?.conversionsValue) || 0 });
    }
  } catch (e) { fehler.push("Produktdaten: " + String((e as Error).message).slice(0, 120)); }

  const landings: GLanding[] = [];
  try {
    const lp = await g.query(`SELECT campaign.id, landing_page_view.unexpanded_final_url, metrics.cost_micros FROM landing_page_view WHERE segments.date BETWEEN '${since}' AND '${until}'`);
    for (const r of lp) landings.push({ campaignId: String(r.campaign?.id ?? ""), url: String(r.landingPageView?.unexpandedFinalUrl ?? ""), spend: micros(r.metrics?.costMicros) });
  } catch (e) { fehler.push("Zielseiten: " + String((e as Error).message).slice(0, 120)); }

  const lastChange: Record<string, string> = {};
  try {
    const from = new Date(Date.parse(until + "T00:00:00Z") - 20 * 86400000).toISOString().slice(0, 10);
    const ch = await g.query(`SELECT change_event.change_date_time, change_event.campaign, change_event.change_resource_type FROM change_event WHERE change_event.change_date_time >= '${from} 00:00:00' AND change_event.change_date_time <= '${until} 23:59:59' AND change_event.change_resource_type IN ('CAMPAIGN_BUDGET', 'CAMPAIGN') ORDER BY change_event.change_date_time DESC LIMIT 1000`);
    for (const r of ch) {
      const id = /campaigns\/(\d+)/.exec(String(r.changeEvent?.campaign ?? ""))?.[1];
      const t = String(r.changeEvent?.changeDateTime ?? "").replace(" ", "T");
      if (id && t && (!lastChange[id] || t > lastChange[id])) lastChange[id] = t;
    }
  } catch (e) { fehler.push("Änderungsverlauf: " + String((e as Error).message).slice(0, 120)); }

  return { campaigns: Object.values(byId), products, landings, lastChange, fehler };
}

/** Schreibrecht prüfen ohne etwas zu ändern (validateOnly). */
export async function googleSchreibtest(env: Env): Promise<any> {
  try {
    const rows = await new GoogleAds(env).query(`SELECT campaign.id, campaign.name, campaign_budget.resource_name, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED' LIMIT 1`);
    const r = rows[0]; if (!r) return { ok: false, fehler: "keine aktive Kampagne" };
    await googleMutate(env, "campaignBudgets", [{ update: { resourceName: r.campaignBudget.resourceName, amountMicros: String(r.campaignBudget.amountMicros) }, updateMask: "amount_micros" }], true);
    return { ok: true, schreiben: true, getestetAn: r.campaign.name };
  } catch (e) { return { ok: false, schreiben: false, fehler: String((e as Error).message).slice(0, 300) }; }
}
