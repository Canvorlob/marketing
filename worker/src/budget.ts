/**
 * Budget-Freigabe aus der Steuerung (Can, 09.12.2026).
 * Can drückt "Freigeben" → der Worker prüft alles noch einmal und setzt das Meta-Tagesbudget.
 * Schutz: Freigabe-Code (nur der SHA-256-Hash steht im Code). Jede Änderung wird protokolliert.
 */
import { GRAPH_VERSION } from "./meta-insights.ts";
import { googleKampagne, googleBudgetSetzen, googlePausieren } from "./google-ads.ts";

type Env = { KV: KVNamespace; META_TOKEN?: string; [k: string]: unknown };

// Freigabe-Codes: Hash → Name (Klartext-Code bekommt nur die Person selbst)
const CODES: Record<string, string> = {
  "4c4177243baa6fcce106c813106d72e58002c4b93c98248e96c7f4ff134a56bf": "Can",
};
const KV_LOG = "steu:budgetlog:v1";
const MAX_SCHRITT = 0.2; // höchstens ±20 % je Freigabe
const H = { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" };
const out = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: H });

async function sha(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s.trim().toUpperCase()));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function wer(code: string): Promise<string | null> { return CODES[await sha(code ?? "")] ?? null; }

async function graph(env: Env, path: string, init?: RequestInit): Promise<any> {
  const token = String(env.META_TOKEN ?? "").trim();
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${path}${init?.method === "POST" ? "" : sep + "access_token=" + encodeURIComponent(token)}`, init?.method === "POST"
    ? { ...init, body: new URLSearchParams({ ...(Object.fromEntries(new URLSearchParams(String(init.body ?? "")))), access_token: token }) }
    : init);
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) throw new Error(j?.error?.error_user_msg || j?.error?.message || `Meta ${r.status}`);
  return j;
}

export async function budgetLog(env: Env): Promise<any[]> { return JSON.parse((await env.KV.get(KV_LOG)) ?? "[]"); }

/** Darf der Meta-Zugang schreiben? (ads_management) */
export async function berechtigung(env: Env): Promise<any> {
  try {
    const j = await graph(env, "me/permissions");
    const granted = (j.data ?? []).filter((p: any) => p.status === "granted").map((p: any) => p.permission);
    return { ok: true, schreiben: granted.includes("ads_management"), rechte: granted };
  } catch (e) { return { ok: false, fehler: String((e as Error).message) }; }
}

/**
 * Freigabe einer Budgetänderung.
 * steu = aktuelles steuerung.json (Empfehlung), body = { code, id, alt, neu }
 */
export async function freigeben(env: Env, steu: any, body: any, heute: string): Promise<Response> {
  const person = await wer(String(body?.code ?? ""));
  if (!person) return out({ ok: false, fehler: "Freigabe-Code falsch." }, 403);
  const id = String(body?.id ?? ""), alt = Number(body?.alt);
  let neu = Number(body?.neu);
  const k = (steu?.kampagnen ?? []).find((x: any) => x.id === id);
  if (!k) return out({ ok: false, fehler: "Kampagne nicht in der Steuerung gefunden." }, 400);
  const istGoogle = k.kanal === "Google";
  if (!k.jetztUmsetzen || k.budgetNeu == null) return out({ ok: false, fehler: "Für diese Kampagne steht heute keine Anpassung an." }, 400);
  if (Math.round(k.budgetNeu) !== Math.round(neu) || Math.round(k.budgetTag) !== Math.round(alt)) return out({ ok: false, fehler: "Die Empfehlung hat sich geändert – Seite neu laden." }, 409);
  // Rundung kann knapp über 20 % liegen: dann auf genau 20 % begrenzen statt abzulehnen
  let begrenzt = false;
  if (!k.aus && Math.abs(neu / alt - 1) > MAX_SCHRITT + 0.0001) {
    const grenze = Math.round(alt * (neu > alt ? 1 + MAX_SCHRITT : 1 - MAX_SCHRITT) * 100) / 100;
    if (Math.abs(neu - grenze) > Math.max(2, alt * 0.05)) return out({ ok: false, fehler: "Schritt deutlich größer als 20 %." }, 400);
    neu = grenze; begrenzt = true;
  }
  const log = await budgetLog(env);
  if (log.some((e) => e.id === id && e.ok && e.at.slice(0, 10) === heute)) return out({ ok: false, fehler: "Heute schon angepasst." }, 409);

  if (istGoogle) return googleFreigabe(env, k, person, alt, neu, begrenzt, log);
  // Ist-Budget direkt aus Meta – hat jemand anders inzwischen geändert?
  let ist: number;
  try {
    const j = await graph(env, `${id}?fields=daily_budget,name,effective_status`);
    if (j.daily_budget == null) return out({ ok: false, fehler: "Kein Tagesbudget auf dieser Ebene (Lifetime-Budget oder Budget liegt woanders)." }, 400);
    ist = Number(j.daily_budget) / 100;
  } catch (e) { return out({ ok: false, fehler: "Meta nicht lesbar: " + (e as Error).message }, 502); }
  if (Math.abs(ist - alt) > 1) return out({ ok: false, fehler: `Budget wurde inzwischen geändert (jetzt ${ist} €) – nichts gemacht.` }, 409);

  const eintrag: any = { at: new Date().toISOString(), wer: person, id, name: k.name, kategorie: k.kategorie, status: k.status, alt: ist, neu, ok: false };
  try {
    if (k.aus) {
      // Unter 30 €: nicht kürzen, sondern pausieren (Can, 16.12.2026). Budget bleibt stehen.
      eintrag.neu = 0; eintrag.aus = true;
      await graph(env, id, { method: "POST", body: new URLSearchParams({ status: "PAUSED" }).toString() });
      const chk = await graph(env, `${id}?fields=status`);
      eintrag.bestaetigt = 0;
      eintrag.ok = chk.status === "PAUSED";
      if (!eintrag.ok) eintrag.fehler = `Meta zeigt Status ${chk.status}`;
    } else {
    await graph(env, id, { method: "POST", body: new URLSearchParams({ daily_budget: String(Math.round(neu * 100)) }).toString() });
    const chk = await graph(env, `${id}?fields=daily_budget`);
    eintrag.bestaetigt = Number(chk.daily_budget) / 100;
    eintrag.ok = Math.abs(eintrag.bestaetigt - neu) < 1;
    if (!eintrag.ok) eintrag.fehler = `Meta zeigt ${eintrag.bestaetigt} €`;
    }
  } catch (e) { eintrag.fehler = String((e as Error).message).slice(0, 200); }
  if (begrenzt) eintrag.hinweis = `Auf genau 20 % begrenzt: ${neu.toLocaleString("de-DE")} €`;
  log.unshift(eintrag);
  await env.KV.put(KV_LOG, JSON.stringify(log.slice(0, 500)));
  return out(eintrag, eintrag.ok ? 200 : 502);
}

/** Google-Freigabe (Can, 02.01.2027): gleiche Prüfungen wie Meta, Budget über die Google-Ads-API. */
async function googleFreigabe(env: Env, k: any, person: string, alt: number, neu: number, begrenzt: boolean, log: any[]): Promise<Response> {
  let info;
  try { info = await googleKampagne(env, String(k.id)); } catch (e) { return out({ ok: false, fehler: "Google nicht lesbar: " + (e as Error).message }, 502); }
  if (!info) return out({ ok: false, fehler: "Kampagne in Google nicht gefunden." }, 400);
  if (info.geteilt) return out({ ok: false, fehler: "Gemeinsames Budget mehrerer Kampagnen – bitte im Google-Konto ändern." }, 400);
  if (Math.abs(info.budget - alt) > 1) return out({ ok: false, fehler: `Budget wurde inzwischen geändert (jetzt ${info.budget} €) – nichts gemacht.` }, 409);
  const eintrag: any = { at: new Date().toISOString(), wer: person, id: k.id, kanal: "Google", name: k.name, kategorie: k.kategorie, status: k.status, alt: info.budget, neu, ok: false };
  try {
    if (k.aus) {
      eintrag.neu = 0; eintrag.aus = true;
      await googlePausieren(env, String(k.id));
      const chk = await googleKampagne(env, String(k.id));
      eintrag.bestaetigt = 0; eintrag.ok = chk?.status === "PAUSED";
      if (!eintrag.ok) eintrag.fehler = `Google zeigt Status ${chk?.status}`;
    } else {
      await googleBudgetSetzen(env, info.budgetRes, neu);
      const chk = await googleKampagne(env, String(k.id));
      eintrag.bestaetigt = chk?.budget ?? null; eintrag.ok = chk != null && Math.abs(chk.budget - neu) < 1;
      if (!eintrag.ok) eintrag.fehler = `Google zeigt ${chk?.budget} €`;
    }
  } catch (e) { eintrag.fehler = String((e as Error).message).slice(0, 200); }
  if (begrenzt) eintrag.hinweis = `Auf genau 20 % begrenzt: ${neu.toLocaleString("de-DE")} €`;
  log.unshift(eintrag);
  await env.KV.put(KV_LOG, JSON.stringify(log.slice(0, 500)));
  return out(eintrag, eintrag.ok ? 200 : 502);
}
