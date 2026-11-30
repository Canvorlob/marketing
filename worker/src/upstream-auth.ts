import { CORS_HEADERS, json } from "./http.ts";

/** Header, den Leserouten prüfen, sobald UPSTREAM_READ_KEY gesetzt ist. */
export const UPSTREAM_KEY_HEADER = "X-Upstream-Key";

/**
 * Nur diese Pfade prüfen X-Upstream-Key, sobald UPSTREAM_READ_KEY gesetzt ist.
 * REGEL (Can, 11/2026): Die Altrouten (/cockpit.json, /summary.json, /aktion.json,
 * /config.json usw.) bleiben offen. Der Hub liest sie ohne Key – sie hier
 * aufzunehmen legt das Dashboard lahm.
 */
export const PROTECTED_READS = new Set([
  "/meta/insights.json",
  "/meta/activities.json",
  "/meta/ads.json",
  "/orders/lines.json",
  "/lager/reichweite.json",
]);

export function isProtectedRead(pathname: string): boolean {
  return PROTECTED_READS.has(pathname);
}

export function configuredReadKey(env: { UPSTREAM_READ_KEY?: string }): string | null {
  const value = env.UPSTREAM_READ_KEY?.trim() ?? "";
  return value ? value : null;
}

export async function readKeyMatches(provided: string, expected: string): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const [left, right] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(provided)),
      crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    ]);
    const providedBytes = new Uint8Array(left);
    const expectedBytes = new Uint8Array(right);
    if (providedBytes.byteLength !== expectedBytes.byteLength) return false;
    if (typeof crypto.subtle.timingSafeEqual === "function") {
      return crypto.subtle.timingSafeEqual(providedBytes, expectedBytes);
    }
    let diff = 0;
    for (let i = 0; i < providedBytes.length; i += 1) diff |= providedBytes[i] ^ expectedBytes[i];
    return diff === 0;
  } catch {
    return false;
  }
}

export async function authorizeRead(request: Request, env: { UPSTREAM_READ_KEY?: string }): Promise<"disabled" | "ok" | "deny"> {
  const expected = configuredReadKey(env);
  if (!expected) return "disabled";
  try {
    const provided = request.headers.get(UPSTREAM_KEY_HEADER) ?? "";
    return await readKeyMatches(provided, expected) ? "ok" : "deny";
  } catch {
    return "deny";
  }
}

export function preflight(disabled: boolean): Response {
  const headers = new Headers(CORS_HEADERS);
  if (disabled) headers.set("X-Upstream-Auth", "disabled");
  return new Response(null, { status: 204, headers });
}

export function unauthorized(): Response {
  return json({ error: "unauthorized" }, 401);
}

export function markAuthDisabled(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Upstream-Auth", "disabled");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
