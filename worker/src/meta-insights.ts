/**
 * Read-only Meta insights for marketing-steuerung.
 * Graph calls use the existing META_TOKEN and META_ACCOUNT secrets.
 * KV keys are only written under the `mins:` prefix.
 */
import { GraphCallError, MetaUsage, fetchGraphPage, persistMetaUsage } from "./meta-graph.ts";

export const GRAPH_VERSION = "v27.0";
export const CACHE_PREFIX = "mins:";
export const CACHE_TTL_SEC = 15 * 60;
export const MAX_RANGE_DAYS = 400;
export const META_PATH = "/meta/insights.json";

const PURCHASE_TYPES = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"] as const;
const LEVELS = ["campaign", "adset", "ad"] as const;
const PAGE_CAP = 100;
const ID_CHUNK = 50;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export interface MetaEnv {
  KV: KVNamespace;
  META_TOKEN?: string;
  META_ACCOUNT?: string;
}

export interface GraphAction {
  action_type?: string;
  value?: string;
  "7d_click"?: string | number;
}

export interface GraphInsight {
  campaign_id?: string;
  campaign_name?: string;
  adset_id?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: GraphAction[];
  action_values?: GraphAction[];
}

export interface GraphObject {
  id?: string;
  name?: string;
  campaign_id?: string;
  adset_id?: string;
  effective_status?: string;
  daily_budget?: string | number | null;
  lifetime_budget?: string | number | null;
  created_time?: string;
}

export type InsightLevel = (typeof LEVELS)[number];

export interface Metrics {
  spend: number;
  impressions: number;
  clicks: number;
  purchases: number;
  purchase_value: number;
  roas: number | null;
}

export interface InsightRow {
  campaign_id: string | null;
  campaign_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  ad_id: string | null;
  ad_name: string | null;
  effective_status: string | null;
  daily_budget: number | null;
  lifetime_budget: number | null;
  /** Nur auf Kampagnenzeilen. ISO-Zeitpunkt aus dem Kampagnenobjekt. */
  created_time?: string | null;
  in_current: boolean;
  in_previous: boolean;
  spend: number;
  impressions: number;
  clicks: number;
  purchases: number;
  purchase_value: number;
  roas: number | null;
  previous: Metrics;
}

export interface LevelTotals {
  count: number;
  spend: number;
  impressions: number;
  clicks: number;
  purchases: number;
  purchase_value: number;
  roas: number | null;
  previous: {
    count: number;
    spend: number;
    impressions: number;
    clicks: number;
    purchases: number;
    purchase_value: number;
    roas: number | null;
  };
}

export interface LevelBlock {
  rows: InsightRow[];
  totals: LevelTotals;
}

export interface InsightsPayload {
  ok: true;
  since: string;
  until: string;
  timezone: string | null;
  timezone_is_europe_berlin: boolean;
  currency: string | null;
  attribution: "unified";
  graph_version: typeof GRAPH_VERSION;
  previous: { since: string; until: string };
  cached: boolean;
  generated_at: string;
  levels: Record<InsightLevel, LevelBlock | null>;
}

interface GraphErrorBody {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  fbtrace_id?: string;
}

interface GraphPage {
  data?: GraphInsight[] | GraphObject[];
  paging?: { next?: string };
  error?: GraphErrorBody;
  currency?: string;
  timezone_name?: string;
  id?: string;
}

export class MetaGraphError extends Error {
  readonly status: number;
  readonly graph: {
    message: string;
    type: string | null;
    code: number | null;
    error_subcode: number | null;
    fbtrace_id: string | null;
  } | null;

  constructor(
    message: string,
    status: number,
    graph: MetaGraphError["graph"],
  ) {
    super(message);
    this.name = "MetaGraphError";
    this.status = status;
    this.graph = graph;
  }
}

interface RawMetrics {
  spend: number;
  impressions: number;
  clicks: number;
  purchases: number;
  purchaseValue: number;
}

export function inclusiveDays(since: string, until: string): number {
  const start = Date.parse(`${since}T00:00:00Z`);
  const end = Date.parse(`${until}T00:00:00Z`);
  return Math.round((end - start) / 86_400_000) + 1;
}

export function shiftDate(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

/** Immediately preceding window of the same inclusive length. Civil dates, not instants. */
export function previousWindow(since: string, until: string): { since: string; until: string } {
  const days = inclusiveDays(since, until);
  const prevUntil = shiftDate(since, -1);
  return { since: shiftDate(prevUntil, -(days - 1)), until: prevUntil };
}

export function civilDate(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return value;
}

/** 7-day-click only. `value` is ignored because it can include view-through. */
export function readClickWindow(list: GraphAction[] | undefined): number {
  if (!Array.isArray(list)) return 0;
  for (const type of PURCHASE_TYPES) {
    const hit = list.find((action) => action.action_type === type);
    if (!hit) continue;
    return finite(hit.value ?? hit["7d_click"]);
  }
  return 0;
}

/** Meta stores budgets in minor units. 0 means the object has no budget of that kind. */
export function eurosFromMinor(raw: string | number | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  const cents = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  return Math.round(cents) / 100;
}

export function assembleLevel(
  level: InsightLevel,
  currentRows: GraphInsight[],
  previousRows: GraphInsight[],
  objects: ReadonlyMap<string, GraphObject>,
): LevelBlock {
  const buckets = new Map<string, { names: NameFields; current: RawMetrics | null; previous: RawMetrics | null }>();
  absorb(buckets, level, currentRows, "current");
  absorb(buckets, level, previousRows, "previous");

  const rows: InsightRow[] = [];
  for (const [id, bucket] of buckets) {
    const object = objects.get(id);
    const current = bucket.current ? emitMetrics(bucket.current) : emptyMetrics();
    const previous = bucket.previous ? emitMetrics(bucket.previous) : emptyMetrics();
    const budgets = level === "ad" ? { daily_budget: null, lifetime_budget: null } : {
      daily_budget: eurosFromMinor(object?.daily_budget),
      lifetime_budget: eurosFromMinor(object?.lifetime_budget),
    };
    rows.push({
      campaign_id: bucket.names.campaign_id ?? text(object?.campaign_id),
      campaign_name: bucket.names.campaign_name ?? (level === "campaign" ? text(object?.name) : null),
      adset_id: level === "campaign" ? null : (bucket.names.adset_id ?? text(object?.adset_id)),
      adset_name: bucket.names.adset_name ?? (level === "adset" ? text(object?.name) : null),
      ad_id: bucket.names.ad_id,
      ad_name: bucket.names.ad_name ?? (level === "ad" ? text(object?.name) : null),
      effective_status: text(object?.effective_status),
      daily_budget: budgets.daily_budget,
      lifetime_budget: budgets.lifetime_budget,
      ...(level !== "ad" ? { created_time: text(object?.created_time) } : {}),
      in_current: bucket.current != null,
      in_previous: bucket.previous != null,
      spend: current.spend,
      impressions: current.impressions,
      clicks: current.clicks,
      purchases: current.purchases,
      purchase_value: current.purchase_value,
      roas: current.roas,
      previous,
    });
  }

  rows.sort((a, b) => {
    if (b.spend !== a.spend) return b.spend - a.spend;
    return entityId(level, a).localeCompare(entityId(level, b));
  });

  return { rows, totals: totalsFor(rows) };
}

export async function handleMetaInsights(
  request: Request,
  env: MetaEnv,
  now: () => number = Date.now,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS } });
  }
  if (request.method !== "GET") {
    return json({ error: "Nur GET.", status: 405 }, 405, { allow: "GET, OPTIONS" });
  }

  const url = new URL(request.url);
  const since = civilDate(url.searchParams.get("since"));
  const until = civilDate(url.searchParams.get("until"));
  if (!since || !until) {
    return json({ error: "since und until sind Kalenderdaten YYYY-MM-DD (Europe/Berlin).", status: 400 }, 400);
  }
  if (since > until) {
    return json({ error: "since liegt nach until.", status: 400 }, 400);
  }
  const days = inclusiveDays(since, until);
  if (days > MAX_RANGE_DAYS) {
    return json({ error: `Zeitraum ist laenger als ${MAX_RANGE_DAYS} Tage.`, status: 400 }, 400);
  }
  const levels = parseLevels(url.searchParams.get("level"));
  if (!levels) {
    return json({ error: "level muss campaign, adset, ad oder all sein.", status: 400 }, 400);
  }

  const token = env.META_TOKEN?.trim() ?? "";
  const account = env.META_ACCOUNT?.trim() ?? "";
  if (!token || !account) {
    return json({ error: "META_TOKEN/META_ACCOUNT fehlen im Worker", status: 503 }, 503);
  }
  let accountId: string;
  try {
    accountId = normalizeAccount(account);
  } catch (error) {
    const message = error instanceof Error ? error.message : "META_ACCOUNT ist ungueltig";
    return json({ error: message, status: 500 }, 500);
  }

  const levelKey = levels.length === LEVELS.length ? "all" : levels[0];
  const cacheKey = cacheKeyFor(levelKey, since, until);
  const fresh = url.searchParams.get("fresh") === "1";
  const stored = await readCache(env, cacheKey, now, true);
  if (!fresh && stored && !stored.stale) return json({ ...stored.payload, cached: true }, 200);

  try {
    const usage = new MetaUsage();
    usage.onNote = (percent) => persistMetaUsage(env, percent, now());
    const prior = previousWindow(since, until);
    const accountBody = await graphJson(token, accountUrl(accountId), usage);
    const pairs: { level: InsightLevel; current: GraphInsight[]; previous: GraphInsight[] }[] = [];
    for (const level of levels) {
      pairs.push({
        level,
        current: await graphPages<GraphInsight>(token, insightsUrl(accountId, level, since, until), usage),
        previous: await graphPages<GraphInsight>(token, insightsUrl(accountId, level, prior.since, prior.until), usage),
      });
    }

    const levelsOut: Record<InsightLevel, LevelBlock | null> = { campaign: null, adset: null, ad: null };
    for (const pair of pairs) {
      const ids = new Set<string>();
      for (const row of pair.current) {
        const id = rowId(pair.level, row);
        if (id) ids.add(id);
      }
      for (const row of pair.previous) {
        const id = rowId(pair.level, row);
        if (id) ids.add(id);
      }
      const objects = await fetchObjects(token, accountId, pair.level, [...ids], usage);
      levelsOut[pair.level] = assembleLevel(pair.level, pair.current, pair.previous, objects);
    }

    const timezone = text(accountBody.timezone_name);
    const payload: InsightsPayload = {
      ok: true,
      since,
      until,
      timezone,
      timezone_is_europe_berlin: timezone === "Europe/Berlin",
      currency: text(accountBody.currency),
      attribution: "unified",
      graph_version: GRAPH_VERSION,
      previous: prior,
      cached: false,
      generated_at: new Date(now()).toISOString(),
      levels: levelsOut,
    };
    await writeCache(env, cacheKey, payload);
    return json(payload, 200);
  } catch (error) {
    if (stored && error instanceof MetaGraphError && (error.status === 429 || error.status === 503)) {
      return json({ ...stored.payload, cached: true }, 200);
    }
    if (error instanceof MetaGraphError) {
      console.error(JSON.stringify({
        message: "meta insights failed",
        status: error.status,
        graph_code: error.graph?.code ?? null,
      }));
      const body: { error: string; status: number; graph?: NonNullable<MetaGraphError["graph"]> } = {
        error: error.message,
        status: error.status,
      };
      if (error.graph) body.graph = error.graph;
      return json(body, error.status);
    }
    const detail = error instanceof Error ? error.message : "unknown";
    console.error(JSON.stringify({ message: "meta insights failed", status: 500, detail: scrub(detail) }));
    return json({ error: "Meta-Insights konnten nicht geladen werden.", status: 500 }, 500);
  }
}

function parseLevels(raw: string | null): InsightLevel[] | null {
  if (raw == null || raw === "" || raw === "all") return [...LEVELS];
  if (raw === "campaign" || raw === "adset" || raw === "ad") return [raw];
  return null;
}

function normalizeAccount(raw: string): string {
  const id = raw.replace(/^act_/, "");
  if (!/^\d+$/.test(id)) throw new Error("META_ACCOUNT ist ungueltig");
  return id;
}

function cacheKeyFor(level: string, since: string, until: string): string {
  const key = `${CACHE_PREFIX}v2:${level}:${since}:${until}`;
  if (!key.startsWith(CACHE_PREFIX)) throw new Error("cache key");
  return key;
}

async function readCache(
  env: MetaEnv,
  key: string,
  now: () => number,
  allowStale = false,
): Promise<{ payload: InsightsPayload; stale: boolean } | null> {
  let raw: string | null;
  try {
    raw = await env.KV.get(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as InsightsPayload;
    if (parsed.graph_version !== GRAPH_VERSION || parsed.attribution !== "unified" || !parsed.generated_at) return null;
    const age = now() - Date.parse(parsed.generated_at);
    const stale = !Number.isFinite(age) || age < 0 || age > CACHE_TTL_SEC * 1000;
    if (stale && !allowStale) return null;
    return { payload: parsed, stale };
  } catch {
    return null;
  }
}

async function writeCache(env: MetaEnv, key: string, payload: InsightsPayload): Promise<void> {
  try {
    await env.KV.put(key, JSON.stringify(payload), { expirationTtl: CACHE_TTL_SEC });
  } catch {
    console.error(JSON.stringify({ message: "meta insights cache write failed" }));
  }
}

function accountUrl(accountId: string): string {
  const params = new URLSearchParams({ fields: "currency,timezone_name" });
  return `https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}?${params.toString()}`;
}

function insightsUrl(accountId: string, level: InsightLevel, since: string, until: string): string {
  const fields = level === "campaign"
    ? "campaign_id,campaign_name,spend,impressions,clicks,actions,action_values"
    : level === "adset"
      ? "campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,action_values"
      : "campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,actions,action_values";
  const params = new URLSearchParams({
    level,
    fields,
    time_range: JSON.stringify({ since, until }),
    // Can 07.12.2026: gleiche Zählweise wie im Werbeanzeigenmanager (Attributionseinstellung der Anzeigengruppe, i. d. R. 7 T Klick + 1 T Ansicht)
    use_unified_attribution_setting: "true",
    limit: "500",
  });
  return `https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}/insights?${params.toString()}`;
}

function objectUrl(accountId: string, level: InsightLevel, ids: string[]): string {
  const edge = level === "campaign" ? "campaigns" : level === "adset" ? "adsets" : "ads";
  const fields = level === "ad"
    ? "id,name,campaign_id,adset_id,effective_status"
    : level === "adset"
      ? "id,name,campaign_id,effective_status,daily_budget,lifetime_budget,created_time"
      : "id,name,effective_status,daily_budget,lifetime_budget,created_time";
  const params = new URLSearchParams({
    fields,
    filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]),
    limit: "500",
  });
  return `https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}/${edge}?${params.toString()}`;
}

async function fetchObjects(
  token: string,
  accountId: string,
  level: InsightLevel,
  ids: string[],
  usage: MetaUsage,
): Promise<Map<string, GraphObject>> {
  const map = new Map<string, GraphObject>();
  for (let index = 0; index < ids.length; index += ID_CHUNK) {
    const slice = ids.slice(index, index + ID_CHUNK);
    const rows = await graphPages<GraphObject>(token, objectUrl(accountId, level, slice), usage);
    for (const row of rows) {
      if (row.id) map.set(row.id, row);
    }
  }
  return map;
}

async function graphPages<T>(token: string, firstUrl: string, usage: MetaUsage): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let next: string | null = firstUrl;
  while (next) {
    if (seen.has(next) || seen.size >= PAGE_CAP) {
      throw new MetaGraphError("Meta-Paging ist unvollstaendig und wurde abgebrochen.", 502, null);
    }
    seen.add(next);
    const page = await graphJson(token, next, usage);
    if (Array.isArray(page.data)) rows.push(...(page.data as T[]));
    const follow = page.paging?.next;
    if (!follow) {
      next = null;
    } else if (!isGraphUrl(follow)) {
      throw new MetaGraphError("Meta-Paging lieferte eine ungueltige Folge-URL.", 502, null);
    } else {
      next = follow;
    }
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

async function graphJson(token: string, url: string, usage: MetaUsage): Promise<GraphPage> {
  try {
    return await fetchGraphPage<GraphPage>(token, url, usage);
  } catch (error) {
    if (error instanceof GraphCallError) throw new MetaGraphError(error.message, error.status, error.graph);
    throw error;
  }
}

function scrub(text: string): string {
  return text
    .replace(/access_token=[^&\s"']+/gi, "access_token=redacted")
    .replace(/Bearer\s+\S+/gi, "Bearer redacted")
    .slice(0, 300);
}

interface NameFields {
  campaign_id: string | null;
  campaign_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  ad_id: string | null;
  ad_name: string | null;
}

function absorb(
  buckets: Map<string, { names: NameFields; current: RawMetrics | null; previous: RawMetrics | null }>,
  level: InsightLevel,
  rows: GraphInsight[],
  side: "current" | "previous",
): void {
  for (const row of rows) {
    const id = rowId(level, row);
    if (!id) continue;
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { names: namesFrom(level, row), current: null, previous: null };
      buckets.set(id, bucket);
    } else {
      fillNames(bucket.names, namesFrom(level, row));
    }
    const metrics = metricsFrom(row);
    bucket[side] = bucket[side] ? addRaw(bucket[side], metrics) : metrics;
  }
}

function namesFrom(level: InsightLevel, row: GraphInsight): NameFields {
  return {
    campaign_id: text(row.campaign_id),
    campaign_name: text(row.campaign_name),
    adset_id: level === "campaign" ? null : text(row.adset_id),
    adset_name: level === "campaign" ? null : text(row.adset_name),
    ad_id: level === "ad" ? text(row.ad_id) : null,
    ad_name: level === "ad" ? text(row.ad_name) : null,
  };
}

function fillNames(target: NameFields, extra: NameFields): void {
  (Object.keys(target) as (keyof NameFields)[]).forEach((key) => {
    if (target[key] == null && extra[key] != null) target[key] = extra[key];
  });
}

function metricsFrom(row: GraphInsight): RawMetrics {
  return {
    spend: finite(row.spend),
    impressions: finite(row.impressions),
    clicks: finite(row.clicks),
    purchases: readClickWindow(row.actions),
    purchaseValue: readClickWindow(row.action_values),
  };
}

function addRaw(left: RawMetrics, right: RawMetrics): RawMetrics {
  return {
    spend: left.spend + right.spend,
    impressions: left.impressions + right.impressions,
    clicks: left.clicks + right.clicks,
    purchases: left.purchases + right.purchases,
    purchaseValue: left.purchaseValue + right.purchaseValue,
  };
}

function emitMetrics(raw: RawMetrics): Metrics {
  const spend = round2(raw.spend);
  const purchase_value = round2(raw.purchaseValue);
  return {
    spend,
    impressions: Math.round(raw.impressions),
    clicks: Math.round(raw.clicks),
    purchases: round4(raw.purchases),
    purchase_value,
    roas: roasOf(purchase_value, spend),
  };
}

function emptyMetrics(): Metrics {
  return { spend: 0, impressions: 0, clicks: 0, purchases: 0, purchase_value: 0, roas: null };
}

function totalsFor(rows: InsightRow[]): LevelTotals {
  const current = emptyRaw();
  const previous = emptyRaw();
  let currentCount = 0;
  let previousCount = 0;
  for (const row of rows) {
    if (row.in_current) {
      currentCount += 1;
      current.spend += row.spend;
      current.impressions += row.impressions;
      current.clicks += row.clicks;
      current.purchases += row.purchases;
      current.purchaseValue += row.purchase_value;
    }
    if (row.in_previous) {
      previousCount += 1;
      previous.spend += row.previous.spend;
      previous.impressions += row.previous.impressions;
      previous.clicks += row.previous.clicks;
      previous.purchases += row.previous.purchases;
      previous.purchaseValue += row.previous.purchase_value;
    }
  }
  const currentMetrics = emitMetrics(current);
  const previousMetrics = emitMetrics(previous);
  return {
    count: currentCount,
    spend: currentMetrics.spend,
    impressions: currentMetrics.impressions,
    clicks: currentMetrics.clicks,
    purchases: currentMetrics.purchases,
    purchase_value: currentMetrics.purchase_value,
    roas: currentMetrics.roas,
    previous: {
      count: previousCount,
      spend: previousMetrics.spend,
      impressions: previousMetrics.impressions,
      clicks: previousMetrics.clicks,
      purchases: previousMetrics.purchases,
      purchase_value: previousMetrics.purchase_value,
      roas: previousMetrics.roas,
    },
  };
}

function emptyRaw(): RawMetrics {
  return { spend: 0, impressions: 0, clicks: 0, purchases: 0, purchaseValue: 0 };
}

function rowId(level: InsightLevel, row: GraphInsight): string | null {
  if (level === "campaign") return text(row.campaign_id);
  if (level === "adset") return text(row.adset_id);
  return text(row.ad_id);
}

function entityId(level: InsightLevel, row: InsightRow): string {
  if (level === "campaign") return row.campaign_id ?? "";
  if (level === "adset") return row.adset_id ?? "";
  return row.ad_id ?? "";
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function finite(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e4) / 1e4;
}

function roasOf(purchaseValue: number, spend: number): number | null {
  if (!(spend > 0)) return null;
  return round4(purchaseValue / spend);
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}
