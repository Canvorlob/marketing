/**
 * Gemeinsamer Meta-Abruf für Insights, Ads und Activities.
 * Ein Usage-Zähler gilt für den ganzen Request. Über 75 Prozent wird nicht weiter abgerufen.
 */

export const USAGE_STOP_PERCENT = 75;
export const ACTIVITY_USAGE_LIMIT = 50;
export const META_USAGE_KEY = "mact:usage";
export const META_USAGE_TTL_SEC = 15 * 60;
export const META_RETRY_WAITS_MS = [1000, 2000];

const RETRY_LIMIT = 2;

export class GraphCallError extends Error {
  readonly status: number;
  readonly graph: {
    message: string;
    type: string | null;
    code: number | null;
    error_subcode: number | null;
    fbtrace_id: string | null;
  } | null;

  constructor(message: string, status: number, graph: GraphCallError["graph"]) {
    super(message);
    this.name = "GraphCallError";
    this.status = status;
    this.graph = graph;
  }
}

export class MetaUsage {
  percent = 0;
  onNote?: (percent: number) => void | Promise<void>;
  readonly stopAt: number;
  readonly inclusive: boolean;

  constructor(stopAt = USAGE_STOP_PERCENT, inclusive = false) {
    this.stopAt = stopAt;
    this.inclusive = inclusive;
  }

  async note(headers: Headers): Promise<void> {
    this.percent = Math.max(this.percent, usagePercent(headers));
    await this.remember();
  }

  async remember(): Promise<void> {
    if (this.percent <= 0) return;
    try {
      await this.onNote?.(this.percent);
    } catch {
      console.error(JSON.stringify({ message: "meta usage persist failed" }));
    }
  }

  blocked(): boolean {
    return this.inclusive ? this.percent >= this.stopAt : this.percent > this.stopAt;
  }
}

export async function persistMetaUsage(env: { KV: KVNamespace }, percent: number, at = Date.now()): Promise<void> {
  if (!Number.isFinite(percent) || percent <= 0 || !Number.isFinite(at)) return;
  try {
    await env.KV.put(META_USAGE_KEY, JSON.stringify({ percent, at }), { expirationTtl: META_USAGE_TTL_SEC });
  } catch {
    console.error(JSON.stringify({ message: "meta usage cache write failed" }));
  }
}

/** Aktuelle Auslastung, oder null wenn kein frischer Stand in KV liegt. */
export async function readMetaUsage(env: { KV: KVNamespace }, now = Date.now()): Promise<{ percent: number; at: number } | null> {
  try {
    const raw = await env.KV.get(META_USAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { percent?: unknown; at?: unknown };
    const percent = typeof parsed.percent === "number" ? parsed.percent : Number(parsed.percent);
    const at = typeof parsed.at === "number" ? parsed.at : Number(parsed.at);
    if (!Number.isFinite(percent) || !Number.isFinite(at)) return null;
    if (now - at > META_USAGE_TTL_SEC * 1000 || at > now + 60_000) return null;
    return { percent, at };
  } catch {
    return null;
  }
}

let waitForRetry = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Tests setzen eine Wartezeit ohne echten Schlaf. */
export function setMetaRetryWait(wait: (ms: number) => Promise<void>): void {
  waitForRetry = wait;
}

export function isRetryableCode(code: number | null, message = ""): boolean {
  if (/reduce the amount of data/i.test(message)) return true;
  if (code == null) return false;
  if (code === 1 || code === 2 || code === 4 || code === 17 || code === 32 || code === 613) return true;
  return code >= 80000 && code <= 80014;
}

export function usagePercent(headers: Headers): number {
  let max = 0;
  max = Math.max(max, percentIn(headers.get("x-app-usage")));
  max = Math.max(max, percentIn(headers.get("x-business-use-case-usage")));
  max = Math.max(max, percentIn(headers.get("x-ad-account-usage")));
  return max;
}

export async function fetchGraphPage<T>(token: string, url: string, usage: MetaUsage, retries = RETRY_LIMIT): Promise<T> {
  if (usage.blocked()) {
    await usage.remember();
    throw new GraphCallError(`Meta-Auslastung liegt ueber ${usage.stopAt} Prozent. Kein weiterer Abruf.`, 429, null);
  }
  const limit = Math.max(0, retries);
  let last: GraphCallError | null = null;
  for (let attempt = 0; attempt <= limit; attempt += 1) {
    if (attempt > 0) await waitForRetry(META_RETRY_WAITS_MS[attempt - 1] ?? 2000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
    } catch {
      throw new GraphCallError("Meta-Graph ist nicht erreichbar.", 503, null);
    }
    await usage.note(response.headers);
    const text = await response.text();
    let body: T & { error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string } };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new GraphCallError(`Meta antwortete nicht mit JSON (HTTP ${response.status}).`, response.status >= 500 ? 503 : 502, null);
    }
    if (response.ok && !body.error) return body;
    const error = body.error ?? { message: `HTTP ${response.status}` };
    const code = typeof error.code === "number" ? error.code : null;
    const message = scrub(error.message || "Unbekannter Graph-Fehler");
    last = new GraphCallError(prefixFor(finalStatus(response.status, code, message)) + message, finalStatus(response.status, code, message), {
      message,
      type: error.type ?? null,
      code,
      error_subcode: typeof error.error_subcode === "number" ? error.error_subcode : null,
      fbtrace_id: error.fbtrace_id ?? null,
    });
    if (!isRetryableCode(code, message) || attempt === limit) {
      if (last.status === 429 && usage.percent <= USAGE_STOP_PERCENT) {
        usage.percent = 100;
        await usage.remember();
      }
      throw last;
    }
  }
  throw last ?? new GraphCallError("Meta-Abruf fehlgeschlagen.", 503, null);
}

function finalStatus(httpStatus: number, code: number | null, message: string): number {
  if (httpStatus === 429 || (code != null && isRateCode(code))) return 429;
  if (code === 1 || code === 2 || /reduce the amount of data/i.test(message)) return 503;
  if (code != null && (code === 102 || code === 104 || code === 190)) return 401;
  if (httpStatus >= 400 && httpStatus < 500) return httpStatus;
  return 503;
}

function isRateCode(code: number): boolean {
  if (code === 4 || code === 17 || code === 32 || code === 613) return true;
  return code >= 80000 && code <= 80014;
}

function prefixFor(status: number): string {
  if (status === 429) return "Meta rate limit: ";
  if (status === 401) return "Meta-Token abgelehnt: ";
  return "Meta: ";
}

function percentIn(raw: string | null): number {
  if (!raw) return 0;
  try {
    return walk(JSON.parse(raw));
  } catch {
    return 0;
  }
}

function walk(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((max, item) => Math.max(max, walk(item)), 0);
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  let max = 0;
  for (const key of ["call_count", "total_cputime", "total_time"]) {
    const parsed = Number(record[key]);
    if (Number.isFinite(parsed)) max = Math.max(max, parsed);
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") max = Math.max(max, walk(nested));
  }
  return max;
}

function scrub(text: string): string {
  return text.replace(/access_token=[^&\s"']+/gi, "access_token=redacted").replace(/Bearer\s+\S+/gi, "Bearer redacted").slice(0, 300);
}
