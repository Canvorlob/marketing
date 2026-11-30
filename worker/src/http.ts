import { MAX_RANGE_DAYS, civilDate, inclusiveDays, shiftDate } from "./meta-insights.ts";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Access-Control-Allow-Headers": "*, X-Upstream-Key",
};

export const CACHE_TTL_SEC = 15 * 60;

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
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

/** OPTIONS and non-GET are answered here. GET returns null so the route continues. */
export function rejectUnlessGet(request: Request): Response | null {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS_HEADERS } });
  if (request.method !== "GET") return json({ error: "Nur GET.", status: 405 }, 405, { allow: "GET, OPTIONS" });
  return null;
}

export function readDateRange(
  url: URL,
  options?: { defaultDays?: number; maxDays?: number; now?: number },
): { since: string; until: string } | Response {
  const sinceRaw = url.searchParams.get("since");
  const untilRaw = url.searchParams.get("until");
  const sinceMissing = sinceRaw == null || sinceRaw === "";
  const untilMissing = untilRaw == null || untilRaw === "";
  let since = sinceMissing ? null : civilDate(sinceRaw);
  let until = untilMissing ? null : civilDate(untilRaw);
  if (sinceMissing && untilMissing && options?.defaultDays) {
    until = berlinDate(options.now ?? Date.now());
    since = shiftDate(until, -(options.defaultDays - 1));
  }
  if (!since || !until) {
    return json({ error: "since und until sind Kalenderdaten YYYY-MM-DD (Europe/Berlin).", status: 400 }, 400);
  }
  if (since > until) return json({ error: "since liegt nach until.", status: 400 }, 400);
  const maxDays = options?.maxDays ?? MAX_RANGE_DAYS;
  if (inclusiveDays(since, until) > maxDays) {
    return json({ error: `Zeitraum ist laenger als ${maxDays} Tage.`, status: 400 }, 400);
  }
  return { since, until };
}

export function isRange(value: { since: string; until: string } | Response): value is { since: string; until: string } {
  return !(value instanceof Response);
}

/** Calendar date in Europe/Berlin, YYYY-MM-DD. */
export function berlinDate(now: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

export async function readCache(env: { KV: KVNamespace }, key: string): Promise<string | null> {
  if (!key.startsWith("ords:") && !key.startsWith("mact:") && !key.startsWith("mads:") && !key.startsWith("lrw:")) {
    throw new Error("cache key");
  }
  try {
    return await env.KV.get(key);
  } catch {
    return null;
  }
}

export async function writeCache(env: { KV: KVNamespace }, key: string, body: string, ttlSec = CACHE_TTL_SEC): Promise<void> {
  if (!key.startsWith("ords:") && !key.startsWith("mact:") && !key.startsWith("mads:") && !key.startsWith("lrw:")) {
    throw new Error("cache key");
  }
  try {
    await env.KV.put(key, body, { expirationTtl: ttlSec });
  } catch {
    console.error(JSON.stringify({ message: "read route cache write failed" }));
  }
}
