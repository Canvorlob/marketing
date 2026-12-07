import { berlinDate, isRange, json, readCache, readDateRange, rejectUnlessGet, writeCache } from "./http.ts";
import { ACTIVITY_USAGE_LIMIT, GraphCallError, MetaUsage, fetchGraphPage, persistMetaUsage, readMetaUsage } from "./meta-graph.ts";
import { GRAPH_VERSION } from "./meta-insights.ts";

export const ACTIVITIES_PATH = "/meta/activities.json";
export const ADS_PATH = "/meta/ads.json";
export const ADS_PAGE_LIMIT = 50;
export const ACTIVITY_PAGE_LIMIT = 25;
export const META_READ_CACHE_SEC = 60 * 60;
export const ACTIVITY_FRESH_SEC = 6 * 60 * 60;
export const ACTIVITY_KEEP_SEC = 7 * 24 * 60 * 60;
export const ADS_FIELDS = [
  "id",
  "name",
  "effective_status",
  "campaign{name}",
  "creative{object_type,video_id,instagram_permalink_url,effective_object_story_id,asset_feed_spec{videos,images},object_story_spec{link_data{link,child_attachments{link}},video_data{call_to_action}}}",
].join(",");

const ACTIVITY_TYPES = new Set([
  "update_campaign_budget",
  "update_ad_set_budget",
  "update_campaign_run_status",
  "update_ad_set_run_status",
  "update_ad_run_status",
]);

interface MetaEnv {
  KV: KVNamespace;
  META_TOKEN?: string;
  META_ACCOUNT?: string;
}

interface GraphErrorBody {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  fbtrace_id?: string;
}

interface GraphPage<T> {
  data?: T[];
  paging?: { next?: string };
  error?: GraphErrorBody;
}

export class MetaReadError extends Error {
  readonly status: number;
  readonly graph: { message: string; type: string | null; code: number | null; error_subcode: number | null; fbtrace_id: string | null } | null;

  constructor(message: string, status: number, graph: MetaReadError["graph"]) {
    super(message);
    this.name = "MetaReadError";
    this.status = status;
    this.graph = graph;
  }
}

interface Activity {
  event_time?: string;
  event_type?: string;
  object_id?: string;
  object_type?: string;
  extra_data?: string;
}

interface Creative {
  object_type?: string;
  video_id?: string;
  instagram_permalink_url?: string;
  effective_object_story_id?: string;
  asset_feed_spec?: { videos?: unknown[]; images?: unknown[] };
  object_story_spec?: {
    link_data?: { link?: string; child_attachments?: { link?: string }[] };
    video_data?: { call_to_action?: { value?: { link?: string } } };
  };
}

interface AdNode {
  id?: string;
  name?: string;
  effective_status?: string;
  campaign?: { name?: string };
  creative?: Creative | null;
}

export interface ActivityChange {
  campaign_id: string;
  changed_at: string;
  object_id?: string;
  level?: "campaign" | "adset" | "ad";
  kind?: "budget" | "status" | null;
}

export interface CatalogAd {
  id: string;
  name: string;
  campaign_name: string;
  effective_status: string;
  format: "video" | "image" | "carousel";
  link: string | null;
}

export async function handleActivities(request: Request, env: MetaEnv, now: () => number = Date.now): Promise<Response> {
  const rejected = rejectUnlessGet(request);
  if (rejected) return rejected;
  const range = readDateRange(new URL(request.url), { defaultDays: 7, maxDays: 7, now: now() });
  if (!isRange(range)) return range;
  const account = accountOf(env);
  if (account instanceof Response) return account;
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  const key = `mact:v4:${range.since}:${range.until}`;
  const stored = await readActivityCache(env, key);
  const known = await readMetaUsage(env, now());
  // Ohne bekannten Verbrauch nur bei ausdrücklich frischer Anfrage abrufen (Steuerung braucht heutige Budgetänderungen)
  if ((known == null && !fresh) || (known != null && known.percent >= (fresh ? 85 : ACTIVITY_USAGE_LIMIT))) return staleOrLimited(stored);
  const ageSec = stored ? (now() - Date.parse(stored.cached_at)) / 1000 : Number.POSITIVE_INFINITY;
  if (!fresh && stored && ageSec >= 0 && ageSec < ACTIVITY_FRESH_SEC) {
    return json({ since: stored.since, until: stored.until, changes: stored.changes, stale: false }, 200);
  }
  const usage = new MetaUsage(fresh ? 85 : ACTIVITY_USAGE_LIMIT, true);
  usage.percent = known?.percent ?? 0;
  usage.onNote = (percent) => persistMetaUsage(env, percent, now());
  if (usage.blocked()) return staleOrLimited(stored);
  try {
    const budget = await graphPages<Activity>(account.token, activitiesUrl(account.id, "BUDGET", range.since, range.until), usage, 0);
    const status = await graphPages<Activity>(account.token, activitiesUrl(account.id, "STATUS", range.since, range.until), usage, 0);
    for (const e of budget) (e as any)._kind = "budget";
    for (const e of status) (e as any)._kind = "status";
    const changes = await toChanges(account.token, account.id, [...budget, ...status], range.since, range.until, usage);
    const body = { since: range.since, until: range.until, changes, cached_at: new Date(now()).toISOString() };
    await writeCache(env, key, JSON.stringify(body), ACTIVITY_KEEP_SEC);
    return json({ since: body.since, until: body.until, changes: body.changes, stale: false }, 200);
  } catch (error) {
    if (isThrottle(error)) return staleOrLimited(stored);
    return metaError(error);
  }
}

export async function handleAds(request: Request, env: MetaEnv): Promise<Response> {
  const rejected = rejectUnlessGet(request);
  if (rejected) return rejected;
  const account = accountOf(env);
  if (account instanceof Response) return account;
  const url = new URL(request.url);
  const allStatuses = url.searchParams.get("status") === "all";
  const fresh = url.searchParams.get("fresh") === "1";
  const key = allStatuses ? "mads:v2:all" : "mads:v2:active";
  if (!fresh) {
    const cached = await readCache(env, key);
    if (cached) return json(JSON.parse(cached) as { ads: CatalogAd[] }, 200);
  }
  const usage = new MetaUsage();
  usage.onNote = (percent) => persistMetaUsage(env, percent);
  try {
    const params = new URLSearchParams({ fields: ADS_FIELDS, limit: String(ADS_PAGE_LIMIT) });
    if (!allStatuses) {
      params.set("filtering", JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]));
    }
    const nodes = await graphPages<AdNode>(account.token, `https://graph.facebook.com/${GRAPH_VERSION}/act_${account.id}/ads?${params.toString()}`, usage);
    const ads = nodes.flatMap((node) => {
      const ad = toAd(node);
      return ad ? [ad] : [];
    }).sort((a, b) => a.campaign_name.localeCompare(b.campaign_name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const body = { ads };
    await writeCache(env, key, JSON.stringify(body), META_READ_CACHE_SEC);
    return json(body, 200);
  } catch (error) {
    const cached = await readCache(env, key);
    if (cached && isThrottle(error)) return json(JSON.parse(cached) as { ads: CatalogAd[] }, 200);
    return metaError(error);
  }
}

export function adFormat(name: string, creative: Creative | null | undefined): "video" | "image" | "carousel" {
  const type = (creative?.object_type ?? "").toUpperCase();
  const children = creative?.object_story_spec?.link_data?.child_attachments;
  const videos = creative?.asset_feed_spec?.videos?.length ?? 0;
  if (type === "CAROUSEL" || (Array.isArray(children) && children.length > 1) || /(^|[_\- ])CAROUSEL([_\- ]|$)/.test(name.toUpperCase())) {
    return "carousel";
  }
  if (type === "VIDEO" || Boolean(creative?.video_id) || Boolean(creative?.object_story_spec?.video_data) || videos > 0 || /(^|[_\- ])(VID|VIDEO)([_\- ]|$)/.test(name.toUpperCase())) {
    return "video";
  }
  return "image";
}

export function adLink(creative: Creative | null | undefined): string | null {
  const instagram = creative?.instagram_permalink_url?.trim();
  if (instagram) return instagram;
  const direct = creative?.object_story_spec?.link_data?.link?.trim();
  if (direct) return direct;
  const child = creative?.object_story_spec?.link_data?.child_attachments?.find((item) => item.link?.trim())?.link?.trim();
  if (child) return child;
  const action = creative?.object_story_spec?.video_data?.call_to_action?.value?.link?.trim();
  if (action) return action;
  const story = creative?.effective_object_story_id?.trim();
  if (story) return `https://www.facebook.com/${story}`;
  return null;
}

export function toAd(node: AdNode): CatalogAd | null {
  const id = node.id?.trim();
  if (!id) return null;
  const name = node.name?.trim() ?? "";
  return {
    id,
    name,
    campaign_name: node.campaign?.name?.trim() ?? "",
    effective_status: node.effective_status?.trim() ?? "",
    format: adFormat(name, node.creative),
    link: adLink(node.creative),
  };
}

async function toChanges(token: string, accountId: string, events: Activity[], since: string, until: string, usage: MetaUsage): Promise<ActivityChange[]> {
  const selected = events.filter((event) => {
    if (!event.event_type || !ACTIVITY_TYPES.has(event.event_type) || !event.object_id || !event.event_time) return false;
    const day = eventDay(event.event_time);
    return day != null && day >= since && day <= until;
  });
  const adsets = new Set<string>();
  const ads = new Set<string>();
  for (const event of selected) {
    if (campaignIdFromExtra(event.extra_data) || levelOf(event) === "campaign") continue;
    if (levelOf(event) === "adset") adsets.add(event.object_id as string);
    if (levelOf(event) === "ad") ads.add(event.object_id as string);
  }
  const adsetCampaigns = await parentCampaigns(token, accountId, "adsets", [...adsets], usage);
  const adCampaigns = await parentCampaigns(token, accountId, "ads", [...ads], usage);
  const changes: ActivityChange[] = [];
  for (const event of selected) {
    const extra = campaignIdFromExtra(event.extra_data);
    const level = levelOf(event);
    const campaignId = extra
      || (level === "campaign" ? event.object_id : null)
      || (level === "adset" ? adsetCampaigns.get(event.object_id as string) : null)
      || (level === "ad" ? adCampaigns.get(event.object_id as string) : null);
    if (!campaignId || !event.event_time) continue;
    changes.push({ campaign_id: campaignId, changed_at: event.event_time, object_id: event.object_id as string, level, kind: (event as any)._kind ?? null } as ActivityChange);
  }
  changes.sort((a, b) => a.changed_at.localeCompare(b.changed_at) || a.campaign_id.localeCompare(b.campaign_id));
  return changes;
}

function levelOf(event: Activity): "campaign" | "adset" | "ad" {
  const type = event.event_type ?? "";
  const objectType = (event.object_type ?? "").toUpperCase();
  if (type.startsWith("update_campaign_") || objectType === "CAMPAIGN_GROUP") return "campaign";
  if (type.startsWith("update_ad_set_") || objectType === "ADSET" || objectType === "AD_SET") return "adset";
  if (objectType === "CAMPAIGN" && type.startsWith("update_ad_set_")) return "adset";
  return "ad";
}

function campaignIdFromExtra(extra: string | undefined): string | null {
  if (!extra) return null;
  try {
    const parsed = JSON.parse(extra) as { campaign_id?: unknown };
    return typeof parsed.campaign_id === "string" && parsed.campaign_id.trim() ? parsed.campaign_id.trim() : null;
  } catch {
    return null;
  }
}

async function parentCampaigns(token: string, accountId: string, edge: "adsets" | "ads", ids: string[], usage: MetaUsage): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (let index = 0; index < ids.length; index += 25) {
    const slice = ids.slice(index, index + 25);
    if (!slice.length) continue;
    const params = new URLSearchParams({
      fields: "id,campaign_id",
      filtering: JSON.stringify([{ field: "id", operator: "IN", value: slice }]),
      limit: String(ACTIVITY_PAGE_LIMIT),
    });
    const rows = await graphPages<{ id?: string; campaign_id?: string }>(token, `https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}/${edge}?${params.toString()}`, usage, 0);
    for (const row of rows) {
      if (row.id && row.campaign_id) map.set(row.id, row.campaign_id);
    }
  }
  return map;
}

function nextDay(d: string): string { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); }

function activitiesUrl(accountId: string, category: "BUDGET" | "STATUS", since: string, until: string): string {
  const params = new URLSearchParams({
    category,
    since,
    until: nextDay(until), // Meta liest "until" als Tagesbeginn – sonst fehlen Änderungen von heute
    fields: "event_time,event_type,object_id,object_type,extra_data",
    limit: String(ACTIVITY_PAGE_LIMIT),
  });
  return `https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}/activities?${params.toString()}`;
}

function eventDay(eventTime: string): string | null {
  const parsed = Date.parse(eventTime);
  if (!Number.isFinite(parsed)) return null;
  return berlinDate(parsed);
}

function accountOf(env: MetaEnv): { token: string; id: string } | Response {
  const token = env.META_TOKEN?.trim() ?? "";
  const raw = env.META_ACCOUNT?.trim() ?? "";
  if (!token || !raw) return json({ error: "META_TOKEN/META_ACCOUNT fehlen im Worker", status: 503 }, 503);
  const id = raw.replace(/^act_/, "");
  if (!/^\d+$/.test(id)) return json({ error: "META_ACCOUNT ist ungueltig", status: 500 }, 500);
  return { token, id };
}

interface StoredActivities {
  since: string;
  until: string;
  changes: ActivityChange[];
  cached_at: string;
}

async function readActivityCache(env: MetaEnv, key: string): Promise<StoredActivities | null> {
  const raw = await readCache(env, key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredActivities;
    if (!parsed || !Array.isArray(parsed.changes) || typeof parsed.cached_at !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

function staleOrLimited(stored: StoredActivities | null): Response {
  if (!stored) return json({ error: "Meta rate limit: Activities zurueckgestellt, kein Cache vorhanden.", status: 429 }, 429);
  return json({ since: stored.since, until: stored.until, changes: stored.changes, stale: true }, 200);
}

function isThrottle(error: unknown): boolean {
  return (error instanceof GraphCallError || error instanceof MetaReadError) && (error.status === 429 || error.status === 503);
}

function metaError(error: unknown): Response {
  if (error instanceof GraphCallError || error instanceof MetaReadError) {
    const body: { error: string; status: number; graph?: NonNullable<MetaReadError["graph"]> } = { error: error.message, status: error.status };
    if (error.graph) body.graph = error.graph;
    return json(body, error.status);
  }
  console.error(JSON.stringify({ message: "meta read failed", status: 500 }));
  return json({ error: "Meta-Abruf fehlgeschlagen.", status: 500 }, 500);
}

async function graphPages<T>(token: string, firstUrl: string, usage: MetaUsage, retries = 2): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let next: string | null = firstUrl;
  while (next) {
    if (seen.has(next) || seen.size >= 40) throw new GraphCallError("Meta-Paging ist unvollstaendig und wurde abgebrochen.", 503, null);
    seen.add(next);
    const page: GraphPage<T> = await fetchGraphPage<GraphPage<T>>(token, next, usage, retries);
    if (Array.isArray(page.data)) rows.push(...page.data);
    const follow: string | undefined = page.paging?.next;
    if (!follow) next = null;
    else if (!isGraphUrl(follow)) throw new GraphCallError("Meta-Paging lieferte eine ungueltige Folge-URL.", 503, null);
    else next = follow;
  }
  return rows;
}

function isGraphUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "graph.facebook.com";
  } catch {
    return false;
  }
}
