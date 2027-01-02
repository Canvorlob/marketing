import legacy from "../worker.js";
import PRELAUNCH_PLAN from "./prelaunch-plan.json";
import CS_AUFGABEN from "./comingsoon-aufgaben.json";
import { REICHWEITE_PATH, handleReichweite } from "./lager-reichweite.ts";
import { ACTIVITIES_PATH, ADS_PATH, handleActivities, handleAds } from "./meta-catalog.ts";
import { META_PATH, handleMetaInsights, type MetaEnv } from "./meta-insights.ts";
import { ORDERS_PATH, handleOrderLines } from "./orders-lines.ts";
import { berechtigung, budgetLog, freigeben } from "./budget.ts";
import { STEUERUNG_PATH, vorschauEndpoint, anteile, fillOrders, readSteuerung, refreshAdLinks, refreshSevio, storeSteuerung } from "./steuerung.ts";
import { refreshHebelQuellen } from "./hebel.ts";
import type { ShopifyEnv } from "./shopify.ts";
import { authorizeRead, configuredReadKey, isProtectedRead, markAuthDisabled, preflight, unauthorized } from "./upstream-auth.ts";

/**
 * Thin entrypoint. Protected reads are gated here. Every other request,
 * including the cron trigger, is passed to the deployed bundle unchanged.
 */

interface Env extends MetaEnv, ShopifyEnv {
  UPSTREAM_READ_KEY?: string;
  REFRESH_KEY?: string;
}

/** Interner Abruf eigener Routen (ohne Key-Prüfung), für die Steuerung. */
function internal(env: Env, ctx: ExecutionContext) {
  return async (path: string): Promise<any> => {
    const res = await route(new Request("https://intern" + path), env, ctx);
    return res.json();
  };
}

const CRON_STEU_HEBEL = "16 23 * * *";
const CRON_STEU_FILL = "31 23 * * *";
const CRON_STEU_CALC = "46 23 * * *";

const STEU_HEADERS = { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "public,max-age=60" };

async function handleSteuerung(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  // Budget-Freigabe (POST, text/plain JSON → keine Preflight-Anfrage nötig)
  if (url.searchParams.get("freigabe") === "1" && request.method === "POST") {
    const body = JSON.parse(await request.text().catch(() => "{}") || "{}");
    const steu = JSON.parse((await readSteuerung(env as any)) ?? "null");
    const heute = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
    return freigeben(env as any, steu, body, heute);
  }
  if (url.searchParams.get("budgetlog") === "1") return new Response(JSON.stringify(await budgetLog(env as any)), { headers: { ...STEU_HEADERS, "cache-control": "no-store" } });
  if (url.searchParams.get("vorschau") === "1") return new Response(JSON.stringify(await vorschauEndpoint(env as any)), { headers: { ...STEU_HEADERS, "cache-control": "no-store" } });
  if (url.searchParams.get("gperm") === "1") return new Response(JSON.stringify(await (await import("./google-ads.ts")).googleSchreibtest(env as any)), { headers: { ...STEU_HEADERS, "cache-control": "no-store" } });
  if (url.searchParams.get("perm") === "1") return new Response(JSON.stringify(await berechtigung(env as any)), { headers: { ...STEU_HEADERS, "cache-control": "no-store" } });
  if (url.searchParams.get("hebel") === "1") {
    const r = await refreshHebelQuellen(env as any);
    return new Response(JSON.stringify(r), { headers: STEU_HEADERS });
  }
  if (url.searchParams.get("recalc") === "1") {
    // Knopf „Jetzt neu rechnen“ auf der Seite: höchstens alle 10 Minuten
    const last = Number(await env.KV.get("steu:recalc:at") ?? 0);
    if (Date.now() - last < 3 * 60 * 1000) return new Response(JSON.stringify({ ok: false, info: "Gerade erst gerechnet – bitte in ein paar Minuten noch einmal." }), { headers: STEU_HEADERS });
    await env.KV.put("steu:recalc:at", String(Date.now()), { expirationTtl: 3600 });
    try {
      await refreshAdLinks(env as any).catch(() => null);
      await refreshSevio(env as any).catch(() => null); // Aufgaben-Status für den Lücken-Plan frisch holen
      await storeSteuerung(env as any, internal(env, ctx));
      return new Response(JSON.stringify({ ok: true }), { headers: STEU_HEADERS });
    } catch (e) { return new Response(JSON.stringify({ ok: false, info: String((e as Error)?.message ?? e).slice(0, 200) }), { status: 500, headers: STEU_HEADERS }); }
  }
  const av = url.searchParams.get("anteile");
  if (av && /^\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/.test(av)) {
    const [a, b] = av.split("_");
    try { return new Response(JSON.stringify(await anteile(env as any, internal(env, ctx), a, b)), { headers: STEU_HEADERS }); }
    catch (e) { return new Response(JSON.stringify({ error: String((e as Error)?.message ?? e) }), { status: 500, headers: STEU_HEADERS }); }
  }
  if (url.searchParams.get("acts") === "1") {
    // Diagnose: letzte Budget-/Statusänderungen aus Meta (für die 3-Tage-Sperre)
    const j = await internal(env, ctx)("/meta/activities.json?fresh=1").catch((e) => ({ error: String(e) }));
    const ch = (j?.changes ?? []) as any[];
    return new Response(JSON.stringify({ since: j?.since, until: j?.until, stale: j?.stale, error: j?.error, anzahl: ch.length, neueste: [...ch].sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at))).slice(0, 8) }), { headers: STEU_HEADERS });
  }
  if (url.searchParams.get("links") === "1") {
    const r = await refreshAdLinks(env as any);
    return new Response(JSON.stringify(r), { headers: STEU_HEADERS });
  }
  if (url.searchParams.get("fill") === "1") {
    const r = await fillOrders(env as any);
    const sevio = await refreshSevio(env as any);
    return new Response(JSON.stringify({ ...r, sevio }), { headers: STEU_HEADERS });
  }
  const wantsRefresh = url.searchParams.get("refresh") === "1" && !!env.REFRESH_KEY && url.searchParams.get("key") === env.REFRESH_KEY;
  if (!wantsRefresh) {
    const cached = await readSteuerung(env as any);
    if (cached) return new Response(cached, { headers: STEU_HEADERS });
  }
  try {
    const result = await storeSteuerung(env as any, internal(env, ctx));
    return new Response(JSON.stringify(result), { headers: STEU_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error)?.message ?? e) }), { status: 500, headers: STEU_HEADERS });
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === META_PATH) return handleMetaInsights(request, env);
  if (url.pathname === ORDERS_PATH) return handleOrderLines(request, env);
  if (url.pathname === ACTIVITIES_PATH) return handleActivities(request, env);
  if (url.pathname === ADS_PATH) return handleAds(request, env);
  if (url.pathname === REICHWEITE_PATH) return handleReichweite(request, env);
  return legacy.fetch(request, env, ctx);
}


// Wartelisten-Stand je Prelaunch-Familie (Klaviyo-Liste), 10 Min. gecacht, Tageswerte für „seit gestern“
async function wartelistenStand(env: any): Promise<Record<string, { anzahl: number; seitGestern: number | null; stand: string }>> {
  const fams = ((PRELAUNCH_PLAN as any).familien ?? []).filter((f: any) => f?.klaviyo?.liste);
  if (!fams.length || !env.KLAVIYO_KEY) return {};
  const KEY = "pl:wl:v1";
  const st: any = JSON.parse((await env.KV.get(KEY)) ?? '{"updatedAt":null,"listen":{}}');
  const heute = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  if (!st.updatedAt || Date.now() - Date.parse(st.updatedAt) > 10 * 60 * 1000) {
    for (const f of fams) {
      const id = String(f.klaviyo.liste);
      try {
        const r = await fetch(`https://a.klaviyo.com/api/lists/${encodeURIComponent(id)}?additional-fields[list]=profile_count`, {
          headers: { authorization: `Klaviyo-API-Key ${String(env.KLAVIYO_KEY)}`, revision: "2025-10-15", accept: "application/vnd.api+json" },
        });
        if (!r.ok) continue;
        const j: any = await r.json();
        const n = Number(j?.data?.attributes?.profile_count);
        if (!Number.isFinite(n)) continue;
        const l = (st.listen[id] ??= { anzahl: 0, tage: {} });
        l.anzahl = n; l.tage[heute] = n;
        const keys = Object.keys(l.tage).sort(); while (keys.length > 60) delete l.tage[keys.shift()!];
      } catch { /* Klaviyo nicht erreichbar: letzter Stand bleibt */ }
    }
    st.updatedAt = new Date().toISOString();
    await env.KV.put(KEY, JSON.stringify(st), { expirationTtl: 90 * 86400 });
  }
  const out: Record<string, { anzahl: number; seitGestern: number | null; stand: string }> = {};
  for (const f of fams) {
    const l = st.listen[String(f.klaviyo.liste)]; if (!l) continue;
    const frueher = Object.keys(l.tage).filter((d) => d < heute).sort().pop();
    out[f.id] = { anzahl: l.anzahl, seitGestern: frueher ? l.anzahl - l.tage[frueher] : null, stand: st.updatedAt };
  }
  return out;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === STEUERUNG_PATH) return handleSteuerung(request, env, ctx);
    if (url.pathname === "/comingsoon-status.json") {
      // Coming Soon: Häkchen je Produktfamilie (z. B. „shop“ = Produkt im Shop angelegt). POST als text/plain-JSON → keine Preflight-Anfrage.
      const KEY = "cs:status:v1";
      const st: Record<string, Record<string, { done: boolean; at: string; wert?: string }>> = JSON.parse((await env.KV.get(KEY)) ?? "{}");
      if (request.method === "POST") {
        const b = JSON.parse((await request.text().catch(() => "")) || "{}");
        const fam = String(b.fam ?? "").slice(0, 60), feld = String(b.feld ?? "").slice(0, 30);
        if (!/^[a-z0-9-]+$/.test(fam) || !/^[a-z0-9_]+$/.test(feld)) return new Response(JSON.stringify({ ok: false }), { status: 400, headers: STEU_HEADERS });
        (st[fam] ??= {})[feld] = { done: !!b.done, at: new Date().toISOString(), ...(b.wert ? { wert: String(b.wert).slice(0, 200) } : {}) };
        await env.KV.put(KEY, JSON.stringify(st));
      }
      // Aufgaben je Karte: Frist aus der Konfiguration, Status und Titel live aus dem letzten Sevio-Abruf
      const sev = JSON.parse((await env.KV.get("steu:sevio:v1")) ?? "{}");
      const aufgaben: Record<string, Record<string, any>> = {};
      for (const [fam, karten] of Object.entries(CS_AUFGABEN as any)) {
        if (!karten || typeof karten !== "object") continue;
        for (const [feld, k] of Object.entries(karten as any)) {
          const id = (k as any)?.aufgabe_id ?? null;
          (aufgaben[fam] ??= {})[feld] = { id, frist: (k as any)?.frist ?? null, status: id ? sev?.aufgaben?.[id]?.status ?? null : null, titel: id ? sev?.aufgaben?.[id]?.titel ?? null : null };
        }
      }
      return new Response(JSON.stringify({ ok: true, status: st, aufgaben }), { headers: { ...STEU_HEADERS, "cache-control": "no-store" } });
    }
    if (url.pathname === "/prelaunch.json") {
      // Prelaunch-Übersicht aus dem nächtlichen Sevio-Abruf (Quelle: Sevio marketing-export)
      // Nahezu live: ist der letzte Sevio-Abruf älter als 10 Minuten, wird neu geholt (1 Abruf).
      let raw = await env.KV.get("steu:sevio:v1");
      let j = raw ? JSON.parse(raw) : null;
      if (!j || Date.now() - Date.parse(j.generatedAt ?? 0) > 10 * 60 * 1000) {
        const r = await refreshSevio(env as any);
        if (r.ok) { raw = await env.KV.get("steu:sevio:v1"); j = raw ? JSON.parse(raw) : j; }
      }
      const warteliste = await wartelistenStand(env).catch(() => ({}));
      return new Response(JSON.stringify({ generatedAt: j?.generatedAt ?? null, prelaunch: j?.prelaunch ?? null, aufgaben: j?.aufgaben ?? {}, warteliste, plan: PRELAUNCH_PLAN }), { headers: STEU_HEADERS });
    }
    if (!isProtectedRead(url.pathname)) return legacy.fetch(request, env, ctx);
    if (request.method === "OPTIONS") return preflight(configuredReadKey(env) == null);
    const gate = await authorizeRead(request, env);
    if (gate === "deny") return unauthorized();
    const response = await route(request, env, ctx);
    if (gate === "disabled") return markAuthDisabled(response);
    return response;
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Jeder Zeitplan läuft getrennt, damit sich die Läufe das Abruf-Kontingent nicht teilen.
    if (controller.cron === CRON_STEU_HEBEL) { await refreshHebelQuellen(env as any).catch((e) => console.error("hebel", String(e))); return; }
    if (controller.cron === CRON_STEU_FILL) {
      // Anzeigen-Links zuerst: kostet nur, was noch fehlt (Ergebnis bleibt 30 Tage gemerkt)
      await refreshAdLinks(env as any).catch((e) => console.error("links", String(e)));
      await fillOrders(env as any).catch((e) => console.error("steuerung fill", String(e)));
      await refreshSevio(env as any).catch((e) => console.error("sevio", String(e)));
      return;
    }
    if (controller.cron === CRON_STEU_CALC) { await storeSteuerung(env as any, internal(env, ctx)).catch((e) => console.error("steuerung", String(e))); return; }
    await legacy.scheduled(controller, env, ctx);
  },
};
