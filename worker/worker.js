import PNL from "./src/pnl-plan.json";
/**
 * 7 O'CLOCK · Rohertrag-Worker (Cloudflare)
 * Zieht taeglich die Daten selbst (server-seitig, keine Claude/App-Abhaengigkeit)
 * und legt sie in KV ab. Die Overview-Seite holt sie ueber /data.json.
 *
 * Routen:
 *   GET /install            -> startet einmalige Shopify-Genehmigung (OAuth)
 *   GET /auth/callback      -> speichert dauerhaften Shopify-Token in KV
 *   GET /data.json          -> aktuelle 90-Tage-Daten (CORS offen) fuer die Seite
 *   GET /refresh?key=...     -> manueller Refresh (zum Testen)  (key = REFRESH_KEY)
 *   GET /                    -> Status
 *
 * Cron (taeglich 00:01) -> refresh()
 *
 * Bindings/ENV:
 *   KV                (KV Namespace)
 *   SHOPIFY_SHOP      z.B. "7oclock-de"
 *   SHOPIFY_API_KEY   Client-ID der Dev-App
 *   SHOPIFY_API_SECRET (secret) Client-Secret
 *   SHOPIFY_SCOPES    "read_reports,read_analytics"
 *   SHOPIFY_API_VERSION "2026-07"
 *   REFRESH_KEY       (secret) beliebiges Passwort fuer /refresh
 *   GOAFFPRO_ACCESS_TOKEN, GOAFFPRO_PUBLIC_TOKEN  (secret, optional)
 *   META_TOKEN, META_ACCOUNT                      (secret, optional)
 *   GOOGLE_DEV_TOKEN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 *   GOOGLE_REFRESH_TOKEN, GOOGLE_CUSTOMER_ID, GOOGLE_LOGIN_CUSTOMER_ID (secret, optional)
 */

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS", "Access-Control-Allow-Headers": "*" };
const json = (o, s = 200, extra = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", ...extra } });

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/install") return startInstall(url, env);
      if (p === "/auth/callback") return authCallback(url, env);
      if (p === "/data.json") {
        const d = await env.KV.get("rohertrag_data");
        if (!d) return json({ error: "noch keine Daten – bitte /install ausfuehren und /refresh" }, 404, CORS);
        return new Response(d, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/refresh") {
        if (url.searchParams.get("key") !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401);
        const r = await refresh(env);
        return json(r);
      }
      if (p === "/warm") {
        if (url.searchParams.get("key") !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401);
        const since = url.searchParams.get("since") || isoDaysAgo(7);
        const until = url.searchParams.get("until") || isoDaysAgo(1);
        const off = parseInt(url.searchParams.get("off") || "0", 10);
        const force = url.searchParams.get("force") === "1";
        ctx.waitUntil((async () => {
          const built = await fetchCreatives(env, since, until);
          await warmThumbs(env, built.ads.slice(off, off + 24), force);
          const out = await fetchCreatives(env, since, until);
          try { await env.KV.put(`cre:${since}:${until}`, JSON.stringify(out), { expirationTtl: 21600 }); } catch (e) {}
        })());
        return json({ ok: true, queued: true, from: off }, 200, CORS);
      }
      if (p === "/thumb") {
        const id = url.searchParams.get("id");
        if (!id) return new Response("no id", { status: 400, headers: CORS });
        let u = "";
        try { const c = await env.KV.get(`thumb:${id}`); if (c) { const o = JSON.parse(c); u = o.url || ""; } } catch (e) {}
        if (!u || /p64x64/.test(u)) {  // leer ODER altes 64px -> live 600px holen & ueberschreiben (selbstheilend)
          try {
            const j = await (await fetch(`https://graph.facebook.com/v21.0/${id}?fields=creative{id}&access_token=${env.META_TOKEN}`)).json();
            const cid = j && j.creative ? j.creative.id : "";
            if (cid) {
              const sj = await (await fetch(`https://graph.facebook.com/v21.0/${cid}?fields=thumbnail_url&thumbnail_width=600&thumbnail_height=600&access_token=${env.META_TOKEN}`)).json();
              const nu = sj && sj.thumbnail_url ? sj.thumbnail_url : "";
              if (nu) { u = nu; try { await env.KV.put(`thumb:${id}`, JSON.stringify({ url: nu, ts: Date.now() }), { expirationTtl: 3 * 86400 }); } catch (e) {} }
            }
          } catch (e) {}
        }
        if (!u) return new Response("", { status: 404, headers: CORS });
        const img = await fetch(u);
        if (!img.ok) return new Response("", { status: 502, headers: CORS });
        const buf = await img.arrayBuffer();
        return new Response(buf, { headers: { "content-type": img.headers.get("content-type") || "image/jpeg", "cache-control": "public,max-age=86400", ...CORS } });
      }
      if (p === "/crebuild") {
        const since = (url.searchParams.get("since") || isoDaysAgo(7));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const t0 = Date.now();
        let out, err = null;
        try { out = await fetchCreatives(env, since, until); } catch (e) { err = String(e && e.message || e); }
        const ms = Date.now() - t0;
        let put = false;
        if (out) { try { await env.KV.put(`cre:${since}:${until}`, JSON.stringify(out), { expirationTtl: 21600 }); put = true; } catch (e) { err = "KVPUT:" + String(e); } }
        const sample = out && out.ads[0] ? { name: out.ads[0].name, hook: out.ads[0].hook, thumb: out.ads[0].thumb } : null;
        return json({ ms, count: out ? out.count : 0, put, err, generatedAt: out && out.generatedAt, sample }, 200, CORS);
      }
      if (p === "/creatives.json") {
        const since = url.searchParams.get("since");
        const until = url.searchParams.get("until");
        const nocache = url.searchParams.get("fresh") === "1";
        const r = await getCreatives(env, since, until, nocache, ctx);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=120", ...CORS } });
      }
      if (p === "/customers.json") {
        const key = "customers_data";
        const nocache = url.searchParams.get("fresh") === "1";
        if (!nocache) {
          const c = await env.KV.get(key);
          if (c) {
            const o = JSON.parse(c);
            const age = Date.now() - Date.parse(o.generatedAt || 0);
            if (age > 3 * 3600 * 1000 && ctx) { o.stale = true; ctx.waitUntil(buildCustomers(env, key)); }
            o.cache = true;
            return new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
          }
        }
        const out = await buildCustomers(env, key);
        return new Response(JSON.stringify(out), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/nc-ingest") {
        if (url.searchParams.get("key") !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401);
        const body = await req.json();  // { "YYYY-MM-DD": [nc_orders, nc_rev], ... }
        let cur = {};
        try { const n = await env.KV.get("nc_daily"); if (n) cur = JSON.parse(n); } catch (e) {}
        let n = 0; for (const k in body) { cur[k] = body[k]; n++; }
        await env.KV.put("nc_daily", JSON.stringify(cur));
        return json({ ok: true, merged: n, total: Object.keys(cur).length }, 200, CORS);
      }
      if (p === "/clv-ingest") {
        if (url.searchParams.get("key") !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401);
        const body = await req.json();  // { clv30, clv60, clv90, n30, n60, n90, asOf }
        await env.KV.put("clv_data", JSON.stringify(body));
        return json({ ok: true, stored: body }, 200, CORS);
      }
      if (p === "/cockpit.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const r = await buildCockpit(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/config.json") {
        const c = await getConfig(env);
        return new Response(JSON.stringify(c), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=60", ...CORS } });
      }
      if (p === "/config") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        const body = await req.json().catch(() => ({}));
        const pw = (body && body.password) || url.searchParams.get("pw") || "";
        const expected = env.EDIT_PASSWORD || "";
        if (!expected || pw !== expected) return json({ error: "unauthorized" }, 401, CORS);
        const cur = await getConfig(env);
        const allowed = ["ship", "pack", "payPct", "payFix", "shopMonth", "fremdMonth", "fixMonth", "uplift"];
        const patch = (body && body.config) || {};
        for (const k of allowed) if (patch[k] != null && isFinite(+patch[k])) cur[k] = +patch[k];
        cur.updatedAt = new Date().toISOString();
        await env.KV.put("cost_config", JSON.stringify(cur));
        return json({ ok: true, config: cur }, 200, CORS);
      }
      if (p === "/aktion.json") {
        let cfg = null; try { const a = await env.KV.get("aktion_cfg"); if (a) cfg = JSON.parse(a); } catch (e) {}
        return new Response(JSON.stringify(cfg || {}), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=30", ...CORS } });
      }
      if (p === "/aktion") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        const body = await req.json().catch(() => ({}));
        if (!env.EDIT_PASSWORD || (body && body.password) !== env.EDIT_PASSWORD) return json({ error: "unauthorized" }, 401, CORS);
        const cfg = {
          name: String(body.name || "").slice(0, 80), von: String(body.von || "").slice(0, 10), bis: String(body.bis || "").slice(0, 10),
          ziel: +body.ziel || 0, zielMer: +body.zielMer || 3, updatedAt: new Date().toISOString()
        };
        await env.KV.put("aktion_cfg", JSON.stringify(cfg));
        return json({ ok: true, cfg }, 200, CORS);
      }
      if (p === "/forecast.json") {
        try { const r = await buildForecast(env); return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=120", ...CORS } }); }
        catch (e) { return json({ error: String(e && e.message || e) }, 200, CORS); }
      }
      if (p === "/forecast-notes") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        const body = await req.json().catch(() => ({}));
        const pw = (body && body.password) || "";
        if (!env.EDIT_PASSWORD || pw !== env.EDIT_PASSWORD) return json({ error: "unauthorized" }, 401, CORS);
        const month = String(body.month || ""); if (!/^2026-\d\d$/.test(month)) return json({ error: "bad month" }, 400, CORS);
        let notes = {}; try { const n = await env.KV.get("forecast_notes"); if (n) notes = JSON.parse(n); } catch (e) {}
        notes[month] = { why: String(body.why || "").slice(0, 500), loesung: String(body.loesung || "").slice(0, 500) };
        await env.KV.put("forecast_notes", JSON.stringify(notes));
        return json({ ok: true, month, note: notes[month] }, 200, CORS);
      }
      if (p === "/lager-ingest") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        const key = url.searchParams.get("key") || (req.headers.get("x-api-key") || "");
        if (key !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401, CORS);
        const body = await req.json().catch(() => null);
        if (!body) return json({ error: "invalid json" }, 400, CORS);
        body.receivedAt = new Date().toISOString();
        await env.KV.put("lager_data", JSON.stringify(body));
        return json({ ok: true, receivedAt: body.receivedAt }, 200, CORS);
      }
      if (p === "/pickstat-ingest") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        if ((url.searchParams.get("key") || "") !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401, CORS);
        const body = await req.json().catch(() => null);
        if (!body) return json({ error: "invalid json" }, 400, CORS);
        body.generatedAt = new Date().toISOString();
        await env.KV.put("pick_stat", JSON.stringify(body));
        return json({ ok: true, count: body.count }, 200, CORS);
      }
      if (p === "/lagerperf-ingest") {
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        const key = url.searchParams.get("key") || (req.headers.get("x-api-key") || "");
        if (key !== env.REFRESH_KEY) return json({ error: "unauthorized" }, 401, CORS);
        // Erwartet: { mitarbeiter:[{name, pickHeute, packHeute, pickWoche, packWoche, ersteAktion, letzteAktion}], quelle? }
        const body = await req.json().catch(() => null);
        if (!body || !Array.isArray(body.mitarbeiter)) return json({ error: "invalid json (mitarbeiter[] fehlt)" }, 400, CORS);
        body.receivedAt = new Date().toISOString();
        await env.KV.put("lager_perf", JSON.stringify(body));
        return json({ ok: true, receivedAt: body.receivedAt, count: body.mitarbeiter.length }, 200, CORS);
      }
      if (p === "/lagerperf.json") {
        const raw = await env.KV.get("lager_perf");
        let o;
        if (raw) { o = JSON.parse(raw); o.demo = false; }
        else o = lagerPerfDemo();  // Testdaten bis echte JTL-Daten fließen
        return new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=60", ...CORS } });
      }
      if (p === "/ga-install") {
        const u = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID, redirect_uri: GA_REDIRECT, response_type: "code",
          scope: "https://www.googleapis.com/auth/analytics.readonly", access_type: "offline", prompt: "consent", include_granted_scopes: "true"
        }).toString();
        return new Response(null, { status: 302, headers: { location: u } });
      }
      if (p === "/ga-callback") {
        const code = url.searchParams.get("code");
        if (!code) return new Response("Kein Code / abgebrochen.", { status: 400 });
        const body = new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: GA_REDIRECT, grant_type: "authorization_code" });
        const j = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })).json();
        if (!j.refresh_token) return new Response("<h2>Fehler</h2><pre>" + JSON.stringify(j, null, 2) + "</pre><p>Tipp: In Google auf „anderes Konto/erneut zustimmen“, damit ein refresh_token kommt.</p>", { status: 400, headers: { "content-type": "text/html; charset=utf-8" } });
        await env.KV.put("ga_refresh", j.refresh_token);
        await env.KV.delete("ga_property");
        return new Response("<h2>✅ GA4 verbunden</h2><p>Du kannst dieses Fenster schließen. Die CVR-Analyse ist jetzt live.</p>", { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (p === "/ga-test") {
        try {
          const at = await gaAccessToken(env);
          const pid = await gaPropertyId(env, at);
          return json({ ok: true, property: pid }, 200, CORS);
        } catch (e) { return json({ error: String(e && e.message || e) }, 200, CORS); }
      }
      if (p === "/setmix.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        try {
          const r = await buildSetmix(env, since, until);
          return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=180", ...CORS } });
        } catch (e) { return json({ error: String(e && e.message || e) }, 200, CORS); }
      }
      if (p === "/cvr.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        try {
          const r = await buildCvr(env, since, until);
          return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=120", ...CORS } });
        } catch (e) { return json({ error: String(e && e.message || e) }, 200, CORS); }
      }
      if (p === "/refunds.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(0));
        const until = (url.searchParams.get("until") || isoDaysAgo(0));
        const r = await buildRefunds(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=120", ...CORS } });
      }
      if (p === "/lagershop.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(7));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const r = await buildLagershop(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=180", ...CORS } });
      }
      if (p === "/lager.json") {
        const raw = await env.KV.get("lager_data");
        const o = raw ? JSON.parse(raw) : { empty: true };
        return new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=60", ...CORS } });
      }
      if (p === "/orders.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const r = await buildOrders(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/summary.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const r = await buildSummary(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/eu.json") {
        const since = (url.searchParams.get("since") || isoDaysAgo(30));
        const until = (url.searchParams.get("until") || isoDaysAgo(1));
        const r = await buildEU(env, since, until);
        return new Response(JSON.stringify(r), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public,max-age=300", ...CORS } });
      }
      if (p === "/") {
        const tok = await env.KV.get("shopify_token");
        const meta = await env.KV.get("rohertrag_meta");
        return json({ ok: true, shopify_installed: !!tok, last: meta ? JSON.parse(meta) : null });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e && e.stack || e) }, 500, CORS);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await refresh(env);
      // Creative-Cockpit vorwaermen: Standardfenster (7 T) neu ziehen -> Thumbnails frisch (<22h), Cache warm
      try { await getCreatives(env, isoDaysAgo(7), isoDaysAgo(1), true); } catch (e) {}
      // Kunden-Overview neu bauen (nach refresh, damit Spend aus rohertrag_data frisch ist)
      try { await buildCustomers(env, "customers_data"); } catch (e) {}
    })());
  }
};

/* ---------------- Shopify OAuth ---------------- */
function startInstall(url, env) {
  const shop = `${env.SHOPIFY_SHOP}.myshopify.com`;
  const redirect = `${url.origin}/auth/callback`;
  const state = crypto.randomUUID();
  const auth = `https://${shop}/admin/oauth/authorize?client_id=${env.SHOPIFY_API_KEY}` +
    `&scope=${encodeURIComponent(env.SHOPIFY_SCOPES)}&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`;
  return Response.redirect(auth, 302);
}

async function authCallback(url, env) {
  const shop = url.searchParams.get("shop");
  const code = url.searchParams.get("code");
  if (!shop || !code) return json({ error: "missing shop/code" }, 400);
  // HMAC-Verifikation der Callback-Parameter
  const ok = await verifyShopifyHmac(url.searchParams, env.SHOPIFY_API_SECRET);
  if (!ok) return json({ error: "hmac invalid" }, 400);
  const resp = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: env.SHOPIFY_API_KEY, client_secret: env.SHOPIFY_API_SECRET, code })
  });
  const data = await resp.json();
  if (!data.access_token) return json({ error: "kein access_token", data }, 400);
  await env.KV.put("shopify_token", data.access_token);
  // gleich einen ersten Refresh anstossen
  const r = await refresh(env);
  return new Response("<h2>✅ Shopify verbunden.</h2><p>Token gespeichert. Erster Datenabruf: " +
    (r.ok ? "OK, letzter Tag " + r.lastDate : "Fehler – siehe /refresh") + "</p><p>Die Overview aktualisiert sich ab jetzt taeglich von selbst.</p>",
    { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function verifyShopifyHmac(params, secret) {
  const hmac = params.get("hmac");
  if (!hmac) return false;
  const pairs = [];
  for (const [k, v] of params) { if (k === "hmac" || k === "signature") continue; pairs.push(`${k}=${v}`); }
  pairs.sort();
  const msg = pairs.join("&");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  return hex === hmac;
}

/* ---------------- Refresh (alle Quellen) ---------------- */
async function refresh(env) {
  const token = await env.KV.get("shopify_token");
  if (!token) return { ok: false, error: "Shopify nicht installiert – /install ausfuehren" };

  // 1) Shopify: net_sales, shipping_charges, orders, cost_of_goods_sold (95 Tage)
  const shop = await fetchShopify(env, token);            // {date:{net,ship,orders,cogs}}
  const dates = Object.keys(shop).sort();
  if (!dates.length) return { ok: false, error: "Shopify lieferte keine Zeilen" };
  const win = dates;                                       // ganzes Jahr (ab 2026-01-01)
  const lastDate = win[win.length - 1];
  const firstDate = win[0];

  // Geschirr + 9 Kategorien je Tag (fuer Pie, Geschirr-Mix, gmix auf der Seite)
  let gesch = {}, cats = {};
  try { const bt = await fetchShopifyByType(env, token); gesch = bt.gesch; cats = bt.cats; } catch (e) {}

  const sources = { shopify: true, goaffpro: false, meta: false, google: false };

  // 2) Meta (optional)
  let meta = {};
  try { if (env.META_TOKEN && env.META_ACCOUNT) { meta = await fetchMeta(env, firstDate, lastDate); sources.meta = true; } } catch (e) { meta = {}; }

  // 3) Google – live via API; bei Fehler/leer Fallback auf KV-Bruecke (google_daily)
  let goog = {};
  try {
    if (env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_DEV_TOKEN) { goog = await fetchGoogle(env, firstDate, lastDate); if (Object.keys(goog).length) sources.google = true; }
  } catch (e) { goog = {}; }
  if (!Object.keys(goog).length) {
    try { const gk = await env.KV.get("google_daily"); if (gk) { goog = JSON.parse(gk); sources.google = sources.google || "kv"; } } catch (e) {}
  }

  // 4) GoAffPro / IFM (optional) – Monats-Totals -> pro-Tag-Rate
  let ifmDay = {};
  try {
    if (env.GOAFFPRO_ACCESS_TOKEN && env.GOAFFPRO_PUBLIC_TOKEN) {
      const months = [...new Set(win.map(d => d.slice(0, 7)))];
      const ymax = lastDate;
      for (const ym of months) {
        const [y, m] = ym.split("-").map(Number);
        const total = await fetchGoaffproMonth(env, y, m, ymax);
        // Teiler = Anzahl Tage dieses Monats bis lastDate
        const daysInMonth = new Date(y, m, 0).getDate();
        const div = (ym === lastDate.slice(0, 7)) ? Number(lastDate.slice(8, 10)) : daysInMonth;
        for (const d of win) if (d.slice(0, 7) === ym) ifmDay[d] = total / div;
      }
      sources.goaffpro = true;
    }
  } catch (e) { ifmDay = {}; }

  // Vorherige gute Marketing-Werte laden: ein Meta-/Google-Ausfall darf einen bereits
  // gespeicherten Wert NIE mit 0 ueberschreiben (Ad-Spend eines vergangenen Tages faellt nie auf 0).
  const prevMeta = {}, prevGoog = {};
  try { const old = await env.KV.get("rohertrag_data"); if (old) { const od = JSON.parse(old); for (const row of (od.data || [])) { const dt = String(row[0]); if (+row[5] > 0) prevMeta[dt] = +row[5]; if (+row[6] > 0) prevGoog[dt] = +row[6]; } } } catch (e) {}

  // DATA-Zeilen bauen  [date, net, cogs, ship, orders, meta, goog, ifmDay, gnet, gcog, gross, disc, returns]
  const CAT_ORDER = ["Gläser","Keramikbecher","Bettwäsche","Servieren & Bowls","Aufbewahrung","Vasen & Bloom","Servietten","Spiegel","Wandregal"];
  const today0 = isoDaysAgo(0);
  const DATA = win.map(d => {
    const s = shop[d]; const g = gesch[d] || [0, 0];
    // fuer vergangene Tage den letzten guten Wert bewahren, falls die API 0/leer liefert (heute darf 0 bleiben, waechst noch)
    const mv = (meta[d] > 0 || d === today0) ? (meta[d] || 0) : (prevMeta[d] || 0);
    const gv = (goog[d] > 0 || d === today0) ? (goog[d] || 0) : (prevGoog[d] || 0);
    return [d, r2(s.net), r2(s.cogs), r2(s.ship), s.orders, r2(mv), r4(gv), r2(ifmDay[d] || 0), r2(g[0]), r2(g[1]), r2(s.gross || 0), r2(s.disc || 0), r2(s.returns || 0)];
  });
  const CATS = {};
  for (const d of win) CATS[d] = (cats[d] || new Array(9).fill(0)).map(r2);

  const payload = { generatedAt: new Date().toISOString(), lastDate, firstDate, days: DATA.length, sources, catOrder: CAT_ORDER, data: DATA, cats: CATS };
  await env.KV.put("rohertrag_data", JSON.stringify(payload));
  await env.KV.put("rohertrag_meta", JSON.stringify({ generatedAt: payload.generatedAt, lastDate, days: DATA.length, sources }));
  return { ok: true, lastDate, days: DATA.length, sources };
}

const DEFAULT_CONFIG = { ship: 6.56, pack: 0.80, payPct: 0.0255, payFix: 0.16, shopMonth: 2500, fremdMonth: 3000, fixMonth: 158000, matPct: 29, shipPayPackPct: 15.5, uplift: 0.20 };
async function getConfig(env) {
  let c = {}; try { const raw = await env.KV.get("cost_config"); if (raw) c = JSON.parse(raw); } catch (e) {}
  return { ...DEFAULT_CONFIG, ...c };
}
const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
const r4 = x => Math.round((x + Number.EPSILON) * 10000) / 10000;

/* ---------------- Shopify Datenabruf (ShopifyQL) ---------------- */
async function fetchShopify(env, token) {
  const ver = env.SHOPIFY_API_VERSION || "2026-07";
  const shop = `${env.SHOPIFY_SHOP}.myshopify.com`;
  const q = `{ shopifyqlQuery(query: "FROM sales SHOW net_sales, shipping_charges, orders, cost_of_goods_sold, gross_sales, discounts, sales_reversals TIMESERIES day SINCE 2026-01-01 UNTIL yesterday") { tableData { columns { name } rows } } }`;
  const resp = await fetch(`https://${shop}/admin/api/${ver}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query: q })
  });
  const j = await resp.json();
  const sq = j && j.data && j.data.shopifyqlQuery;
  if (!sq || !sq.tableData) throw new Error("ShopifyQL Fehler: " + JSON.stringify(j).slice(0, 500));
  const out = {};
  for (const row of sq.tableData.rows) {
    const d = String(row.day).slice(0, 10);
    out[d] = { net: +row.net_sales || 0, ship: +row.shipping_charges || 0, orders: +row.orders || 0, cogs: +row.cost_of_goods_sold || 0, gross: +row.gross_sales || 0, disc: Math.abs(+row.discounts || 0), returns: Math.abs(+row.sales_reversals || 0) };
  }
  return out;
}

/* ---------------- Shopify: Geschirr + Kategorien je Tag ---------------- */
// Reihenfolge = catOrder. Gefilterte Abfragen (WHERE IN + TIMESERIES) je Bucket
// -> je 1 Zeile/Tag, umgeht das ~1000-Zeilen-Limit der GROUP-BY-Abfrage.
// Alte + neue Produkttyp-Namen (Shopify-Taxonomie wurde ~Aug/Sep 2026 umbenannt) — beides listen, damit die ganze Jahresreihe matcht.
const BUCKETS = [
  ["Trinkglas","Weinglas","Karaffe","Karaffe & Gläser-Set"],                                             // Gläser
  ["Keramik Becher/Tassen","Keramikbecher","Tassen","Tasse","Espresso-Tasse","Untertasse","Matcha-Set"], // Keramikbecher
  ["Einzelbettwäsche","Doppelbettwäsche","Bettwäsche","Kissenbezug"],                                     // Bettwäsche
  ["Dipschale","Salatbowl","Bowl","Dessertschale","Teller","Servierbretter","Servierbrett","Besteck","Krug"], // Servieren & Bowls
  ["Aufbewahrung","Vorratsglas"],                                                                          // Aufbewahrung
  ["Vasen","Vase","Kunstblume"],                                                                           // Vasen & Bloom
  ["Servietten","Serviette","Serviettenringe","Serviettenring"],                                          // Servietten
  ["Spiegel"],                                                                                             // Spiegel
  ["Wandregal","Regal"]                                                                                   // Wandregal
];
async function sqlRows(env, token, ql) {
  const ver = env.SHOPIFY_API_VERSION || "2026-07";
  const shop = `${env.SHOPIFY_SHOP}.myshopify.com`;
  const resp = await fetch(`https://${shop}/admin/api/${ver}/graphql.json`, {
    method: "POST", headers: { "content-type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query: `{ shopifyqlQuery(query: ${JSON.stringify(ql)}) { tableData { rows } } }` })
  });
  const j = await resp.json();
  const rows = j && j.data && j.data.shopifyqlQuery && j.data.shopifyqlQuery.tableData && j.data.shopifyqlQuery.tableData.rows;
  if (!rows) throw new Error("SQL: " + JSON.stringify(j).slice(0, 200));
  return rows;
}
async function fetchShopifyByType(env, token) {
  const gesch = {}, cats = {};
  for (const r of await sqlRows(env, token, "FROM sales SHOW net_sales, cost_of_goods_sold WHERE product_type IN ('Geschirr','Geschirr-Set') TIMESERIES day SINCE 2026-01-01 UNTIL yesterday")) {
    const d = String(r.day).slice(0, 10); gesch[d] = [+r.net_sales || 0, +r.cost_of_goods_sold || 0];
  }
  for (let i = 0; i < BUCKETS.length; i++) {
    const inlist = BUCKETS[i].map(x => "'" + x.replace(/'/g, "''") + "'").join(",");
    const rows = await sqlRows(env, token, `FROM sales SHOW net_sales WHERE product_type IN (${inlist}) TIMESERIES day SINCE 2026-01-01 UNTIL yesterday`);
    for (const r of rows) { const d = String(r.day).slice(0, 10); if (!cats[d]) cats[d] = new Array(9).fill(0); cats[d][i] = +r.net_sales || 0; }
  }
  return { gesch, cats };
}

/* ---------------- Meta ---------------- */
async function fetchMeta(env, since, until) {
  const acct = String(env.META_ACCOUNT).replace(/^act_/, "");
  let url = `https://graph.facebook.com/v21.0/act_${acct}/insights?fields=spend&level=account&time_increment=1` +
    `&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}&limit=200&access_token=${env.META_TOKEN}`;
  const out = {};
  while (url) {
    const j = await (await fetch(url)).json();
    if (j.error) throw new Error("Meta: " + j.error.message);
    for (const row of (j.data || [])) out[row.date_start] = (out[row.date_start] || 0) + (+row.spend || 0);
    url = j.paging && j.paging.next ? j.paging.next : null;
  }
  return out;
}

/* ---------------- Google Ads ---------------- */
async function googleAccessToken(env) {
  const body = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: "refresh_token" });
  const j = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })).json();
  if (!j.access_token) throw new Error("Google Token: " + JSON.stringify(j));
  return j.access_token;
}
/* ---- GA4 (eigener Analytics-Refresh-Token, Scope analytics.readonly) ---- */
const GA_REDIRECT = "https://rohertrag-worker.can-11b.workers.dev/ga-callback";
async function gaAccessToken(env) {
  const rt = (await env.KV.get("ga_refresh")) || env.GA_REFRESH_TOKEN;
  if (!rt) throw new Error("GA4 nicht verbunden – bitte /ga-install oeffnen");
  const body = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: rt, grant_type: "refresh_token" });
  const j = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })).json();
  if (!j.access_token) throw new Error("GA4 Token: " + JSON.stringify(j));
  return j.access_token;
}
async function gaPropertyId(env, at) {
  let pid = await env.KV.get("ga_property");
  if (pid) return pid;
  const r = await fetch("https://analyticsadmin.googleapis.com/v1beta/accountSummaries", { headers: { authorization: "Bearer " + at } });
  const j = await r.json();
  if (!r.ok) throw new Error("GA property discovery: " + JSON.stringify(j).slice(0, 200));
  let found = null;
  for (const acc of (j.accountSummaries || [])) {
    for (const ps of (acc.propertySummaries || [])) {
      const nm = (ps.displayName || "").toLowerCase();
      if (nm.includes("7oclock") || nm.includes("7 o'clock") || nm.includes("7 oclock")) { found = ps.property; break; }
      if (!found) found = ps.property; // Fallback: erste Property
    }
    if (found && (acc.displayName || "").toLowerCase().includes("7oclock")) break;
  }
  if (!found) throw new Error("keine GA4-Property gefunden");
  pid = found.replace("properties/", "");
  await env.KV.put("ga_property", pid);
  return pid;
}
async function ga4RunReport(env, at, pid, dims, mets, since, until, limit, dimFilter) {
  const body = {
    dateRanges: [{ startDate: since, endDate: until }],
    dimensions: dims.map(d => ({ name: d })),
    metrics: mets.map(m => ({ name: m })),
    limit: String(limit || 2000)
  };
  if (dimFilter) body.dimensionFilter = dimFilter;
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${pid}:runReport`, {
    method: "POST", headers: { authorization: "Bearer " + at, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!r.ok) throw new Error("GA4 runReport: " + JSON.stringify(j).slice(0, 200));
  return (j.rows || []).map(row => ({
    dims: (row.dimensionValues || []).map(v => v.value),
    mets: (row.metricValues || []).map(v => +v.value || 0)
  }));
}
// Google sunsettet API-Versionen ~alle paar Monate. Deshalb versionssicher:
// neueste zuerst, nicht existierende (404) und abgeschaltete (UNSUPPORTED_VERSION) werden
// uebersprungen, die funktionierende Version wird in KV gemerkt. Echte Fehler (Auth/Query) fliegen hoch.
const GADS_VERSIONS = ["v31", "v30", "v29", "v28", "v27", "v26", "v25", "v24", "v23"];
function gadsHeaders(env, at) {
  const h = { "authorization": `Bearer ${at}`, "developer-token": env.GOOGLE_DEV_TOKEN, "content-type": "application/json" };
  if (env.GOOGLE_LOGIN_CUSTOMER_ID) h["login-customer-id"] = String(env.GOOGLE_LOGIN_CUSTOMER_ID).replace(/-/g, "");
  return h;
}
async function gadsSearchStream(env, cid, headers, query) {
  let ver = ""; try { ver = (await env.KV.get("gads_ver")) || ""; } catch (e) {}
  const list = ver ? [ver, ...GADS_VERSIONS.filter(v => v !== ver)] : GADS_VERSIONS;
  let lastErr = "";
  for (const v of list) {
    let resp;
    try { resp = await fetch(`https://googleads.googleapis.com/${v}/customers/${cid}/googleAds:searchStream`, { method: "POST", headers, body: JSON.stringify({ query }) }); } catch (e) { lastErr = "fetch " + v + ": " + (e && e.message); continue; }
    if (resp.status === 404) { lastErr = "404 " + v; continue; }
    const arr = await resp.json();
    const err = arr.error || (Array.isArray(arr) && arr[0] && arr[0].error);
    if (err) {
      const msg = JSON.stringify(arr);
      if (/UNSUPPORTED_VERSION|deprecated|is not found|NOT_FOUND/i.test(msg)) { lastErr = "unsupported " + v; continue; }
      throw new Error(`Google Ads (${v}): ` + msg.slice(0, 400));  // echter Fehler -> sichtbar machen
    }
    if (v !== ver) { try { await env.KV.put("gads_ver", v, { expirationTtl: 7 * 86400 }); } catch (e) {} }
    return arr;
  }
  throw new Error("Google Ads: keine unterstuetzte API-Version (" + lastErr + ")");
}
async function fetchGoogle(env, since, until) {
  const at = await googleAccessToken(env);
  const cid = String(env.GOOGLE_CUSTOMER_ID).replace(/-/g, "");
  const query = `SELECT segments.date, metrics.cost_micros FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`;
  const arr = await gadsSearchStream(env, cid, gadsHeaders(env, at), query);
  const out = {};
  const chunks = Array.isArray(arr) ? arr : [arr];
  for (const ch of chunks) for (const r of (ch.results || [])) {
    const d = r.segments.date; const cost = (+r.metrics.costMicros || 0) / 1e6;
    out[d] = (out[d] || 0) + cost;
  }
  return out;
}

/* ---------------- GoAffPro (IFM) ---------------- */
async function fetchGoaffproMonth(env, y, m, untilDate) {
  const mm = String(m).padStart(2, "0");
  const daysInMonth = new Date(y, m, 0).getDate();
  const last = (`${y}-${mm}` === untilDate.slice(0, 7)) ? Number(untilDate.slice(8, 10)) : daysInMonth;
  let total = 0, off = 0;
  const COUNT = new Set(["approved"]); // Can 03.12.2026: nur freigegebene Provisionen zählen
  while (true) {
    const path = `/v1/admin/orders?fields=commission,status&limit=1000&offset=${off}` +
      `&created_at_min=${y}-${mm}-01&created_at_max=${y}-${mm}-${String(last).padStart(2, "0")}`;
    const j = await (await fetch("https://api.goaffpro.com" + path, {
      headers: { "X-GOAFFPRO-ACCESS-TOKEN": env.GOAFFPRO_ACCESS_TOKEN, "X-GOAFFPRO-PUBLIC-TOKEN": env.GOAFFPRO_PUBLIC_TOKEN, "accept": "application/json" }
    })).json();
    const orders = j.orders || [];
    for (const o of orders) if (COUNT.has(o.status)) total += (+o.commission || 0);
    if (orders.length < 1000) break;
    off += 1000;
  }
  return Math.round(total * 100) / 100;
}
// GoAffPro-Provision (IFM) für einen konkreten Datumsbereich (z. B. heute)
async function fetchGoaffproRange(env, since, until) {
  let total = 0, off = 0; const COUNT = new Set(["approved"]); // Can 03.12.2026: nur freigegebene Provisionen zählen
  while (true) {
    const path = `/v1/admin/orders?fields=commission,status&limit=1000&offset=${off}&created_at_min=${since}&created_at_max=${until}`;
    const j = await (await fetch("https://api.goaffpro.com" + path, {
      headers: { "X-GOAFFPRO-ACCESS-TOKEN": env.GOAFFPRO_ACCESS_TOKEN, "X-GOAFFPRO-PUBLIC-TOKEN": env.GOAFFPRO_PUBLIC_TOKEN, "accept": "application/json" }
    })).json();
    const orders = j.orders || [];
    for (const o of orders) if (COUNT.has(o.status)) total += (+o.commission || 0);
    if (orders.length < 1000) break;
    off += 1000;
  }
  return Math.round(total * 100) / 100;
}
// Live-Werbeausgaben für HEUTE (Meta/Google/Affiliate) — 30-Min-KV-Cache, damit stündlich+ frisch ohne API-Hämmern
async function liveMarketing(env) {
  const today = isoDaysAgo(0);
  // Letzte 3 Tage live, weil der Nacht-Batch (00:01 UTC) den Google-Spend des gerade
  // beendeten Tages oft als 0 einfriert (Google-Ads-API verbucht Kosten mit Stunden-Verzug).
  const days = [isoDaysAgo(2), isoDaysAgo(1), today];
  const since = days[0], until = today;
  try {
    const raw = await env.KV.get("mkt_live");
    if (raw) { const c = JSON.parse(raw); if (c && c.asOf && (Date.now() - Date.parse(c.asOf) < 30 * 60 * 1000) && c.days && c.days[today]) return c; }
  } catch (e) {}
  let metaM = {}, googM = {};
  try { if (env.META_TOKEN && env.META_ACCOUNT) metaM = await fetchMeta(env, since, until); } catch (e) {}
  try { if (env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_DEV_TOKEN) googM = await fetchGoogle(env, since, until); } catch (e) {}
  const out = {};
  for (const d of days) {
    let ifm = 0;
    try { if (env.GOAFFPRO_ACCESS_TOKEN && env.GOAFFPRO_PUBLIC_TOKEN) ifm = await fetchGoaffproRange(env, d, d); } catch (e) {}
    out[d] = [r2(+metaM[d] || 0), r2(+googM[d] || 0), r2(ifm)];
  }
  const res = { asOf: new Date().toISOString(), days: out };
  try { await env.KV.put("mkt_live", JSON.stringify(res)); } catch (e) {}
  return res;
}

/* ---------------- Kunden-Overview (ShopifyQL + Spend + Neukunden-AOV) ---------------- */
const CUST_BASE_ALLTIME = 136031;  // kumulierte Kunden bis 31.12.2025 (ShopifyQL new_customers 2015-2025)

async function buildCustomers(env, key) {
  const out = await fetchCustomers(env);
  try { await env.KV.put(key, JSON.stringify(out), { expirationTtl: 21600 }); } catch (e) {}
  return out;
}

async function fetchCustomers(env) {
  const token = await env.KV.get("shopify_token");
  if (!token) return { error: "Shopify nicht installiert" };
  const rows = await sqlRows(env, token, "FROM sales SHOW orders, net_sales, total_sales, shipping_charges, new_customers, returning_customers TIMESERIES day SINCE 2026-01-01 UNTIL yesterday");
  // Spend je Tag aus dem bereits gebauten Rohertrag-Datensatz (meta+goog+ifm)
  let spend = {};
  try { const rd = await env.KV.get("rohertrag_data"); if (rd) { const p = JSON.parse(rd); for (const d of (p.data || [])) spend[d[0]] = (+d[5] || 0) + (+d[6] || 0) + (+d[7] || 0); } } catch (e) {}
  // Neukunden-AOV je Tag (nightly-Job / Backfill)
  let nc = {};
  try { const n = await env.KV.get("nc_daily"); if (n) nc = JSON.parse(n); } catch (e) {}
  // Sessions + abgeschlossene Checkouts je Tag (fuer CVR)
  let sess = {};
  try {
    const sr = await sqlRows(env, token, "FROM sessions SHOW sessions, sessions_that_completed_checkout TIMESERIES day SINCE 2026-01-01 UNTIL yesterday");
    for (const r of sr) sess[String(r.day).slice(0, 10)] = [+r.sessions || 0, +r.sessions_that_completed_checkout || 0];
  } catch (e) {}
  const days = rows.map(r => {
    const d = String(r.day).slice(0, 10);
    // nc[d] = [pnew, pnewRevGross, pord, pcust] (bezahlte Zähler, €0-Bestellungen ausgeschlossen)
    const ncd = nc[d] || [0, 0, 0, 0];
    const sd = sess[d] || [0, 0];  // [sessions, completed_checkouts]
    return [d, +r.orders || 0, r2(+r.net_sales || 0), r2(+r.total_sales || 0), +r.new_customers || 0, +r.returning_customers || 0, r2(spend[d] || 0), +ncd[0] || 0, r2(+ncd[1] || 0), r2(+r.shipping_charges || 0), +ncd[2] || 0, +ncd[3] || 0, +sd[0] || 0, +sd[1] || 0];
  });
  const ncDates = Object.keys(nc).sort();
  let clv = null;
  try { const c = await env.KV.get("clv_data"); if (c) clv = JSON.parse(c); } catch (e) {}
  return {
    generatedAt: new Date().toISOString(),
    baseAllTime: CUST_BASE_ALLTIME,
    clv,
    firstDate: days.length ? days[0][0] : null,
    lastDate: days.length ? days[days.length - 1][0] : null,
    ncLastDate: ncDates.length ? ncDates[ncDates.length - 1] : null,
    days
  };
}

/* ---------------- Lager-Dashboard (aus Shopify: Pick&Pack) ---------------- */
async function adminGraphQL(env, token, query) {
  const ver = env.SHOPIFY_API_VERSION || "2026-07"; const shop = `${env.SHOPIFY_SHOP}.myshopify.com`;
  const r = await fetch(`https://${shop}/admin/api/${ver}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query }) });
  return r.json();
}
// Echter Rückstand: offen + bezahlt + NICHT storniert, 3–90 Tage alt; klassifiziert (Resolvia.ai = Neusendung)
// Werktage (Mo–Fr) seit dem Erstelltag, das Wochenende zählt NICHT (Lager pickt Sa/So nicht)
function werktageSeit(createdISO) {
  const p = String(createdISO).slice(0, 10).split("-").map(Number);
  let d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  d.setUTCDate(d.getUTCDate() + 1); // ab dem Tag NACH der Bestellung zählen
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let c = 0;
  while (d <= end) { const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) c++; d.setUTCDate(d.getUTCDate() + 1); }
  return c;
}
function backlogStats(liste) {
  const neusendung = liste.filter(x => x.typ === "Neusendung").length;
  const teilweise = liste.filter(x => x.status === "teilweise").length;
  const aeltesteTage = liste.reduce((m, x) => Math.max(m, x.ageTage), 0);
  const aeltesteWt = liste.reduce((m, x) => Math.max(m, x.wtAge || 0), 0);
  const aeltesteDatum = liste.length ? liste.reduce((m, x) => x.created < m ? x.created : m, liste[0].created) : null;
  return { count: liste.length, neusendung, bestellung: liste.length - neusendung, teilweise, offen: liste.length - teilweise, aeltesteTage, aeltesteWt, aeltesteDatum, liste };
}
// Watermark: Erstell-Datum des ZULETZT versandten (fulfilled) Auftrags → bis hierhin wurde schon rausgeschickt
async function lastShippedCreatedDay(env, token) {
  try {
    const q = `{ orders(first:1, sortKey:CREATED_AT, reverse:true, query:"fulfillment_status:fulfilled") { edges { node { createdAt } } } }`;
    const j = await adminGraphQL(env, token, q);
    const e = j && j.data && j.data.orders && j.data.orders.edges && j.data.orders.edges[0];
    return e ? String(e.node.createdAt).slice(0, 10) : null;
  } catch (e) { return null; }
}
async function computeBacklog(env, token) {
  const alt = isoDaysAgo(90);
  let after = null, nodes = [], guard = 0;
  do {
    const q = `{ orders(first:60${after ? `, after:"${after}"` : ""}, reverse:false, sortKey:CREATED_AT, query:"status:open financial_status:paid fulfillment_status:unfulfilled created_at:>=${alt}") { pageInfo { hasNextPage endCursor } edges { node { name legacyResourceId createdAt displayFulfillmentStatus app { name } lineItems(first:30) { edges { node { quantity title variantTitle product { productType } } } } } } } }`;
    const j = await adminGraphQL(env, token, q);
    const o = j && j.data && j.data.orders; if (!o) { if (j && j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 200)); break; }
    for (const e of (o.edges || [])) nodes.push(e.node);
    after = (o.pageInfo && o.pageInfo.hasNextPage) ? o.pageInfo.endCursor : null;
  } while (after && ++guard < 20);
  const wmDay = await lastShippedCreatedDay(env, token); // Tag des jüngsten bereits versandten Auftrags
  const all = nodes.map(n => {
    const age = Math.floor((Date.now() - Date.parse(n.createdAt)) / 86400000);
    const created = String(n.createdAt).slice(0, 10);
    const wtAge = werktageSeit(created); // Werktage offen (Wochenende zählt nicht)
    const typ = (n.app && n.app.name === "Resolvia.ai") ? "Neusendung" : "Bestellung";
    const status = n.displayFulfillmentStatus === "PARTIALLY_FULFILLED" ? "teilweise" : "offen";
    const items = ((n.lineItems && n.lineItems.edges) || []).map(x => x.node);
    const maxQty = items.reduce((m, it) => Math.max(m, +it.quantity || 0), 0);
    const geschirr = items.some(it => it.product && it.product.productType === "Geschirr-Set");
    // Artikel-Keys (Titel + Variante) für Muster-Erkennung
    const artikel = items.map(it => (it.title || "").trim() + (it.variantTitle && it.variantTitle !== "Default Title" ? " – " + it.variantTitle.trim() : "")).filter(Boolean);
    // übersprungen: nicht-Geschirr, offen, und ein NEUERER Auftrag (späterer Tag) wurde schon versandt
    const uebersprungen = !geschirr && !!wmDay && created < wmDay;
    // überfällig = mehr als 3 WERKTAGE offen (Sa/So zählen nicht → kein Montags-Fehlalarm)
    const tier = wtAge > 3 ? "ueberfaellig" : (uebersprungen ? "pruefen" : "frisch");
    return { name: n.name, id: String(n.legacyResourceId), created, ageTage: age, wtAge, typ, status, maxQty, geschirr, uebersprungen, tier, artikel };
  });
  const offenGesamt = backlogStats(all);                          // alle offenen (0–90 Tage) = Pick-Queue
  const ueberfaellig = backlogStats(all.filter(x => x.wtAge > 3)); // Teilmenge > 3 Werktage
  const pruefenListe = all.filter(x => x.tier === "pruefen");      // übersprungen, aber noch nicht überfällig
  const pruefen = backlogStats(pruefenListe);
  // Muster-Erkennung: welche Artikel tauchen in den übersprungenen Aufträgen gehäuft auf?
  const pruefenItems = commonItems(pruefenListe);
  return { offenGesamt, ueberfaellig, pruefen, pruefenItems,
    // Rückwärtskompatibel: Top-Level-Felder = überfällige
    count: ueberfaellig.count, neusendung: ueberfaellig.neusendung, bestellung: ueberfaellig.bestellung,
    teilweise: ueberfaellig.teilweise, offen: ueberfaellig.offen,
    // Älteste offene über ALLE offenen Aufträge (Werktage + Kalender + Datum)
    aeltesteTage: offenGesamt.aeltesteTage, aeltesteWt: offenGesamt.aeltesteWt, aeltesteDatum: offenGesamt.aeltesteDatum,
    liste: ueberfaellig.liste, alleListe: all, wmDay };
}
// Zählt, in wie vielen Aufträgen einer Liste jeder Artikel vorkommt (Auftrags-Häufigkeit, nicht Stückzahl)
function commonItems(liste) {
  const n = liste.length; if (!n) return [];
  const cnt = {};
  for (const o of liste) { const seen = new Set(o.artikel || []); for (const k of seen) cnt[k] = (cnt[k] || 0) + 1; }
  return Object.keys(cnt).map(k => ({ name: k, orders: cnt[k], share: Math.round(cnt[k] / n * 100) }))
    .sort((a, b) => b.orders - a.orders).slice(0, 6);
}
// Testdaten für die Lager-Leistung, bis der JTL-Push echte Daten liefert
function lagerPerfDemo() {
  const now = Date.now(), min = 60000;
  const mk = (name, ph, pk, pw, kw, lastMin, firstH) => ({
    name, pickHeute: ph, packHeute: pk, pickWoche: pw, packWoche: kw,
    letzteAktion: new Date(now - lastMin * min).toISOString(),
    ersteAktion: new Date(now - firstH * 3600000).toISOString()
  });
  return {
    demo: true, generatedAt: new Date().toISOString(),
    mitarbeiter: [
      mk("Maria S.", 182, 64, 812, 300, 2, 6.5),
      mk("Tobias K.", 143, 121, 690, 540, 5, 6.2),
      mk("Ahmed R.", 98, 156, 470, 690, 1, 5.8),
      mk("Lena B.", 76, 40, 360, 210, 41, 6.0),
      mk("Piotr W.", 54, 88, 300, 420, 12, 4.5)
    ]
  };
}
async function lagerWindow(env, token, since, until) {
  let bestellungen = 0; try { const r = (await sqlRows(env, token, `FROM sales SHOW orders SINCE ${since} UNTIL ${until}`))[0] || {}; bestellungen = +r.orders || 0; } catch (e) {}
  let verpackt = 0; try { const r = (await sqlRows(env, token, `FROM fulfillments SHOW orders_fulfilled SINCE ${since} UNTIL ${until}`))[0] || {}; verpackt = +r.orders_fulfilled || 0; } catch (e) {}
  let g = { gesamt: 0, gepackt: 0, offen: 0, partial: 0 };
  try { const rows = await sqlRows(env, token, `FROM sales SHOW orders GROUP BY order_fulfillment_status WHERE product_type = 'Geschirr-Set' SINCE ${since} UNTIL ${until}`); for (const r of rows) { const s = (r.order_fulfillment_status || "").toLowerCase(); const o = +r.orders || 0; g.gesamt += o; if (s === "fulfilled") g.gepackt += o; else if (s === "unfulfilled") g.offen += o; else if (s === "partial") g.partial += o; } } catch (e) {}
  return { bestellungen, verpackt, geschirr: g };
}
async function buildLagershop(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const [ps, pu] = prevWinISO(since, until);
  const cur = await lagerWindow(env, token, since, until);
  const prev = await lagerWindow(env, token, ps, pu);
  const out = { generatedAt: new Date().toISOString(), since, until, prevSince: ps, prevUntil: pu, cur, prev, ueberfaellig: 0, aeltesteTage: 0, aeltesteDatum: null };
  // Rückstand LIVE aus der Order-API (Token hat jetzt read_orders): offen + bezahlt + NICHT storniert, 3–90 Tage
  try {
    const bl = await computeBacklog(env, token);
    out.ueberfaellig = bl.count; out.ueberfaelligSplit = { bestellung: bl.bestellung, neusendung: bl.neusendung }; out.ueberfaelligStatus = { offen: bl.offen, teilweise: bl.teilweise };
    out.aeltesteTage = bl.aeltesteTage; out.aeltesteWt = bl.aeltesteWt; out.aeltesteDatum = bl.aeltesteDatum;
    // Liste = ALLE offenen Aufträge (mit Tier-Ampel + Menge), älteste zuerst
    out.offeneListe = (bl.alleListe || []).slice().sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
    out.wmDay = bl.wmDay || null;
    const og = bl.offenGesamt || {}; out.offenGesamt = og.count || 0; out.offenGesamtSplit = { bestellung: og.bestellung || 0, neusendung: og.neusendung || 0 }; out.offenGesamtStatus = { offen: og.offen || 0, teilweise: og.teilweise || 0 };
    const pr = bl.pruefen || {}; out.pruefen = pr.count || 0; out.pruefenSplit = { bestellung: pr.bestellung || 0, neusendung: pr.neusendung || 0 };
    out.pruefenItems = bl.pruefenItems || [];
  } catch (e) {
    out.backlogErr = String(e && e.message || e);
    try { const r = (await sqlRows(env, token, `FROM sales SHOW orders WHERE order_fulfillment_status = 'unfulfilled' SINCE ${isoDaysAgo(90)} UNTIL ${isoDaysAgo(3)}`))[0] || {}; out.ueberfaellig = +r.orders || 0; } catch (e2) {}
  }
  return out;
}

/* ---------------- Erstattungen (Detail + Quelle Kundenservice/Lager) ---------------- */
function refundQuelle(note) {
  const n = (note || "").toLowerCase();
  if (n.includes("resolvia")) return "Kundenservice";
  return "Lager";
}
async function buildRefunds(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const out = { generatedAt: new Date().toISOString(), since, until };
  const untilNext = addDaysISO(until, 1); // Shopify created_at:<= inklusive Tag
  let after = null, guard = 0, refs = [];
  try {
    do {
      const q = `{ orders(first:40${after ? `, after:"${after}"` : ""}, sortKey:UPDATED_AT, reverse:true, query:"updated_at:>=${since} (financial_status:refunded OR financial_status:partially_refunded)") { pageInfo { hasNextPage endCursor } edges { node { name legacyResourceId currentTotalPriceSet { shopMoney { amount } } totalPriceSet { shopMoney { amount } } refunds { createdAt note totalRefundedSet { shopMoney { amount } } refundLineItems(first:25) { edges { node { quantity subtotalSet { shopMoney { amount } } lineItem { title } } } } } } } } }`;
      const j = await adminGraphQL(env, token, q);
      const o = j && j.data && j.data.orders; if (!o) { if (j && j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300)); break; }
      for (const e of (o.edges || [])) {
        const nd = e.node;
        const orderTotal = +(((nd.totalPriceSet || {}).shopMoney || {}).amount) || 0;
        for (const r of (nd.refunds || [])) {
          const day = String(r.createdAt).slice(0, 10);
          if (day < since || day > until) continue; // nur Refunds im Fenster
          const amount = +(((r.totalRefundedSet || {}).shopMoney || {}).amount) || 0;
          const items = ((r.refundLineItems && r.refundLineItems.edges) || []).map(x => ({
            title: (x.node.lineItem && x.node.lineItem.title) || "—",
            qty: +x.node.quantity || 0,
            amount: +(((x.node.subtotalSet || {}).shopMoney || {}).amount) || 0
          }));
          refs.push({
            order: nd.name, id: String(nd.legacyResourceId), createdAt: r.createdAt, day,
            amount, note: r.note || "", quelle: refundQuelle(r.note),
            items, orderTotal,
            nurGeld: items.length === 0,                 // Erstattung ohne zurückgebuchten Artikel
            ueberBestellwert: orderTotal > 0 && amount > orderTotal + 0.01
          });
        }
      }
      after = (o.pageInfo && o.pageInfo.hasNextPage) ? o.pageInfo.endCursor : null;
    } while (after && ++guard < 30);
  } catch (e) { out.err = String(e && e.message || e); }
  refs.sort((a, b) => b.amount - a.amount);
  // Doppel-Erstattung: gleiche Bestellung >1 Refund im Fenster
  const perOrder = {}; refs.forEach(r => perOrder[r.order] = (perOrder[r.order] || 0) + 1);
  refs.forEach(r => r.doppelt = perOrder[r.order] > 1);
  const sum = arr => Math.round(arr.reduce((a, r) => a + r.amount, 0) * 100) / 100;
  out.refunds = refs;
  out.total = sum(refs);
  out.count = refs.length;
  out.kundenservice = sum(refs.filter(r => r.quelle === "Kundenservice"));
  out.lager = sum(refs.filter(r => r.quelle === "Lager"));
  out.ksCount = refs.filter(r => r.quelle === "Kundenservice").length;
  out.lagerCount = refs.filter(r => r.quelle === "Lager").length;
  // Grund-Aufschlüsselung
  const byGrund = {};
  refs.forEach(r => { const g = r.note.trim() || "(ohne Notiz)"; if (!byGrund[g]) byGrund[g] = { grund: g, amount: 0, count: 0 }; byGrund[g].amount += r.amount; byGrund[g].count++; });
  out.gruende = Object.values(byGrund).map(x => ({ ...x, amount: Math.round(x.amount * 100) / 100 })).sort((a, b) => b.amount - a.amount);
  // Top-Produkte
  const byProd = {};
  refs.forEach(r => r.items.forEach(it => { if (!byProd[it.title]) byProd[it.title] = { title: it.title, amount: 0, qty: 0 }; byProd[it.title].amount += it.amount; byProd[it.title].qty += it.qty; }));
  out.produkte = Object.values(byProd).map(x => ({ ...x, amount: Math.round(x.amount * 100) / 100 })).sort((a, b) => b.amount - a.amount).slice(0, 15);
  out.auffaellig = refs.filter(r => r.ueberBestellwert || r.doppelt).length;
  return out;
}

/* ---------------- CVR-Decomposition (GA4 live) ---------------- */
const CVR_CAT_RULES = [
  ["Bettwäsche/Kissen", ["musselin", "bettwäsche", "duvet", "bedding", "bed linen", "kissenbezug", "pillowcase", "haven"]],
  ["Kunstblumen", ["bouquet", "bloom", "blüte", "bluete", "hortensien", "lilie", "lily", "eukalyptus", "eucalyptus", "levkojen", "calla", "anthurium", "chrysanthem", "farn", "fern", "beeren", "berry", "salbei", "sage", "amaranthus", "muschelblume", "stock", "poppy", "mohnblüt", "nature", "whisper", "wild", "garden", "silence", "escape", "drama"]],
  ["Strohhalme", ["strohhalm", "straw"]],
  ["Untersetzer", ["untersetzer", "coaster"]],
  ["Vasen", ["vase", "flora"]],
  ["Servietten/Ringe", ["serviette", "napkin"]],
  ["Servierbretter", ["servierbrett", "serving board"]],
  ["Salz&Pfeffer", ["salz", "pfeffer", "pepper"]],
  ["Eiswürfel", ["eiswürfel", "ice cube"]],
  ["Deko (Spiegel/Regal)", ["spiegel", "mirror", "wandregal", "shelf"]],
  ["Aufbewahrung", ["aufbewahrung", "storage jar", "caya"]],
  ["Matcha", ["matcha"]],
  ["Besteck", ["besteck", "cutlery"]],
  ["Bundles", ["bundle", "antipasti", "antipasto", "community"]],
  ["Geschirr-Sets", ["geschirrset", "geschirr set", "tableware", "crockery", "24-piece"]],
  ["Geschirr-Einzelteile", ["dipschale", "dip bowl", "bowl", "teller", "plate", "krug", "jug", "untertasse", "saucer"]],
  ["Becher/Tassen", ["becher", "tasse", "mug", "cappuccino", "espresso", "chloé"]],
  ["Karaffen", ["karaffe", "carafe"]],
  ["Gläser & Sets", ["glas", "gläser", "glass", "weinglas", "wine glass", "champagner", "champagne", "trinkglas"]],
];
function cvrCat(name) {
  const s = (name || "").toLowerCase();
  for (const [cat, kws] of CVR_CAT_RULES) if (kws.some(k => s.includes(k))) return cat;
  return "Sonstiges";
}
// Baukasten-/Wunschset-Seiten: eigenes „Produkt", aber Käufe laufen über die einzeln gewählten
// Artikel → konvertieren per Definition nie. Aus der CVR-Analyse ausklammern (verzerren Benchmark/Drücker).
function isBuilderPage(name) {
  const s = (name || "").toLowerCase();
  return /wunschset|wunsch-set|wunsch-strau|erstellen|create your|create your own|bespoke|build your/.test(s);
}
function cvrDecompose(views, conv, minViews) {
  minViews = minViews || 500;
  const rows = [], builders = [];
  for (const name in views) {
    const v = views[name]; if (v < minViews) continue;
    if (isBuilderPage(name)) { const c0 = conv[name] || [0, 0, 0]; builders.push({ name, views: v, cart: c0[0], purch: c0[1] }); continue; }
    const c = conv[name] || [0, 0, 0];
    const cart = c[0], purch = c[1], rev = c[2];
    rows.push({ name, views: v, cart, purch, rev, vc: c[0] / v, vp: purch / v, price: (purch ? rev / purch : null), cat: cvrCat(name) });
  }
  const TV = rows.reduce((a, x) => a + x.views, 0), TC = rows.reduce((a, x) => a + x.cart, 0), TP = rows.reduce((a, x) => a + x.purch, 0);
  const benchVp = TV ? TP / TV : 0, benchVc = TV ? TC / TV : 0;
  rows.forEach(x => x.lost = x.views * (benchVp - x.vp));
  const bands = [["< 15 €", 0, 15], ["15–40 €", 15, 40], ["40–100 €", 40, 100], ["> 100 €", 100, 1e9]];
  const priceBands = [];
  for (const [label, lo, hi] of bands) {
    const sub = rows.filter(x => x.price != null && x.price >= lo && x.price < hi);
    if (!sub.length) continue;
    const v = sub.reduce((a, x) => a + x.views, 0), c = sub.reduce((a, x) => a + x.cart, 0), p = sub.reduce((a, x) => a + x.purch, 0);
    priceBands.push({ band: label, views: v, vc: c / v, vp: p / v, n: sub.length });
  }
  const catMap = {};
  rows.forEach(x => { const d = catMap[x.cat] || (catMap[x.cat] = { v: 0, c: 0, p: 0, r: 0, n: 0 }); d.v += x.views; d.c += x.cart; d.p += x.purch; d.r += x.rev; d.n++; });
  const categories = Object.keys(catMap).map(k => { const d = catMap[k]; return { cat: k, views: d.v, vc: d.c / d.v, vp: d.p / d.v, price: (d.p ? d.r / d.p : 0), n: d.n }; }).sort((a, b) => b.views - a.views);
  const artifacts = rows.filter(x => x.vc < 0.02 && x.views >= 800).map(x => ({ name: x.name, views: x.views, purch: x.purch, cart: x.cart }));
  const drags = rows.slice().sort((a, b) => b.lost - a.lost).slice(0, 12).map(x => ({ name: x.name, views: x.views, vc: x.vc, vp: x.vp, cat: x.cat, lost: Math.round(x.lost), artifact: x.vc < 0.02 }));
  const top = rows.filter(x => x.views >= 1500).sort((a, b) => b.vp - a.vp).slice(0, 10).map(x => ({ name: x.name, views: x.views, vp: x.vp, cat: x.cat }));
  const products = rows.slice().sort((a, b) => b.views - a.views).map(x => ({ name: x.name, views: x.views, cart: x.cart, purch: x.purch, vc: x.vc, vp: x.vp, price: x.price, cat: x.cat, lost: Math.round(x.lost) }));
  const buildersSorted = builders.sort((a, b) => b.views - a.views);
  const buildersViews = buildersSorted.reduce((a, x) => a + x.views, 0);
  return { nProducts: rows.length, totalViews: TV, totalCart: TC, totalPurch: TP, benchVc, benchVp, priceBands, categories, artifacts, drags, top, products, builders: buildersSorted, buildersViews };
}
async function buildCvr(env, since, until) {
  const at = await gaAccessToken(env);
  const pid = await gaPropertyId(env, at);
  const vRows = await ga4RunReport(env, at, pid, ["itemName"], ["itemsViewed"], since, until, 2000);
  const cRows = await ga4RunReport(env, at, pid, ["itemName"], ["itemsAddedToCart", "itemsPurchased", "itemRevenue"], since, until, 2000);
  const views = {}; for (const r of vRows) views[r.dims[0]] = r.mets[0];
  const conv = {}; for (const r of cRows) conv[r.dims[0]] = [r.mets[0], r.mets[1], r.mets[2]];
  // Mindest-Views skalieren mit der Zeitraum-Länge (500 sind auf 30 Tage ausgelegt; 1 Tag sonst = fast nichts)
  const days = Math.max(1, Math.round((Date.parse(until) - Date.parse(since)) / 86400000) + 1);
  const minViews = Math.max(40, Math.min(500, Math.round(500 * days / 30)));
  const d = cvrDecompose(views, conv, minViews);
  d.minViews = minViews; d.days = days;
  // Shop-CVR (Session) aus Shopify
  let shop = { sessions: 0, cvr: 0, cartRate: 0 };
  try {
    const token = await env.KV.get("shopify_token");
    const r = (await sqlRows(env, token, `FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_completed_checkout, conversion_rate SINCE ${since} UNTIL ${until}`))[0] || {};
    const s = +r.sessions || 0;
    shop = { sessions: s, cvr: (+r.conversion_rate || 0), cartRate: s ? (+r.sessions_with_cart_additions || 0) / s : 0, checkouts: +r.sessions_that_completed_checkout || 0 };
  } catch (e) { d.shopErr = String(e && e.message || e); }
  d.shop = shop;
  d.since = since; d.until = until; d.generatedAt = new Date().toISOString();
  return d;
}

/* ---------------- Baukasten (Wunschset) vs. Einzelkauf ---------------- */
const SETMIX_FAMILIES = [
  { key: "glaeser", label: "Gläser", tag: "Wunsch-Set erstellen", types: ["Trinkglas"], slug: "copy-of-wunsch-set-erstellen" },
  { key: "becher", label: "Becher & Tassen", tag: "Becher-Set erstellen", types: ["Keramikbecher", "Tasse"], slug: "keramikbecher-set-erstellen" },
  { key: "aufbewahrung", label: "Aufbewahrung", tag: "Aufbewahrungsglas-Set", types: ["Vorratsglas"], slug: "aufbewahrungsglas-set-erstellen" },
  { key: "strauss", label: "Kunstblumen-Strauß", tag: "Wunsch-Strauß erstellen", types: ["Kunstblume"], slug: "wunsch-strauss-erstellen" },
];
// Echte Konfigurator-Seitenbesuche (Sessions) je Baukasten aus GA4 — der richtige Nenner für die Builder-CVR
async function builderSessions(env, since, until) {
  const res = {};
  try {
    const at = await gaAccessToken(env);
    const pid = await gaPropertyId(env, at);
    const filt = { filter: { fieldName: "pagePath", stringFilter: { matchType: "CONTAINS", value: "-erstellen" } } };
    const rows = await ga4RunReport(env, at, pid, ["pagePath"], ["sessions"], since, until, 2000, filt);
    for (const r of rows) {
      const path = (r.dims[0] || ""); if (path.includes("web-pixels")) continue; // Tracking-Duplikate raus
      for (const f of SETMIX_FAMILIES) if (path.includes(f.slug)) { res[f.key] = (res[f.key] || 0) + (r.mets[0] || 0); break; }
    }
  } catch (e) { res._err = String(e && e.message || e); }
  return res;
}
async function buildSetmix(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const out = { generatedAt: new Date().toISOString(), since, until, families: [] };
  const bsess = await builderSessions(env, since, until);
  for (const f of SETMIX_FAMILIES) {
    const inlist = f.types.map(t => `'${t.replace(/'/g, "")}'`).join(", ");
    let total = { net: 0, units: 0 }, built = { net: 0, units: 0 }, cust = { orders: 0, net: 0, aov: 0 };
    // 0€-Neusendungen (Kanal Resolvia.ai) raus – konsistent mit dem restlichen Controlling
    const NONS = ` AND sales_channel != 'Resolvia.ai'`;
    try { const r = (await sqlRows(env, token, `FROM sales SHOW net_sales, net_items_sold WHERE product_type IN (${inlist})${NONS} SINCE ${since} UNTIL ${until}`))[0] || {}; total = { net: r2(+r.net_sales || 0), units: +r.net_items_sold || 0 }; } catch (e) {}
    try { const r = (await sqlRows(env, token, `FROM sales SHOW net_sales, net_items_sold WHERE product_type IN (${inlist}) AND order_tags CONTAINS '${f.tag}'${NONS} SINCE ${since} UNTIL ${until}`))[0] || {}; built = { net: r2(+r.net_sales || 0), units: +r.net_items_sold || 0 }; } catch (e) {}
    try { const r = (await sqlRows(env, token, `FROM sales SHOW orders, net_sales, average_order_value WHERE order_tags CONTAINS '${f.tag}'${NONS} SINCE ${since} UNTIL ${until}`))[0] || {}; cust = { orders: +r.orders || 0, net: r2(+r.net_sales || 0), aov: r2(+r.average_order_value || 0) }; } catch (e) {}
    const directNet = r2(total.net - built.net), directUnits = total.units - built.units;
    out.families.push({
      key: f.key, label: f.label, tag: f.tag,
      builtNet: built.net, builtUnits: built.units,
      directNet, directUnits,
      totalNet: total.net, totalUnits: total.units,
      builtShareUnits: total.units ? built.units / total.units : 0,
      builtShareNet: total.net ? built.net / total.net : 0,
      custOrders: cust.orders, custNet: cust.net, custAov: cust.aov,
      builderSessions: bsess[f.key] || 0,
      builderCvr: (bsess[f.key] ? cust.orders / bsess[f.key] : null)
    });
  }
  return out;
}

/* ---------------- Bestellübersicht (Region + Bloggerpakete + Neusendungen) ---------------- */
async function ordersRegion(env, token, since, until, where) {
  const w = where ? ` WHERE ${where}` : "";
  const rows = await sqlRows(env, token, `FROM sales SHOW orders GROUP BY shipping_country${w} SINCE ${since} UNTIL ${until}`);
  let total = 0, dach = 0;
  for (const r of rows) { const c = r.shipping_country || ""; const o = +r.orders || 0; total += o; if (DACH.has(c)) dach += o; }
  return { total, dach, nondach: total - dach };
}
async function ordersWindow(env, token, since, until) {
  const all = await ordersRegion(env, token, since, until, null);
  let blogger = { total: 0, dach: 0, nondach: 0 }, neusendung = { total: 0, dach: 0, nondach: 0 };
  try { blogger = await ordersRegion(env, token, since, until, "order_tags CONTAINS 'Bloggerpaket'"); } catch (e) {}
  try { neusendung = await ordersRegion(env, token, since, until, "sales_channel = 'Resolvia.ai'"); } catch (e) {}
  let ns = { total: 0, dach: 0, nondach: 0 };
  try { const rows = await sqlRows(env, token, `FROM sales SHOW net_sales, shipping_charges GROUP BY shipping_country SINCE ${since} UNTIL ${until}`); for (const r of rows) { const c = r.shipping_country || ""; const v = (+r.net_sales || 0) + (+r.shipping_charges || 0); ns.total += v; if (DACH.has(c)) ns.dach += v; } ns.nondach = ns.total - ns.dach; ns.total = r2(ns.total); ns.dach = r2(ns.dach); ns.nondach = r2(ns.nondach); } catch (e) {}
  return { orders: all, blogger, neusendung, netship: ns };
}
async function buildOrders(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const [ps, pu] = prevWinISO(since, until);
  const cur = await ordersWindow(env, token, since, until);
  const prev = await ordersWindow(env, token, ps, pu);
  return { generatedAt: new Date().toISOString(), since, until, prevSince: ps, prevUntil: pu, cur, prev };
}

/* ---------------- Summary (Triple-Whale-Stil: alle KPIs + Vorperiode) ---------------- */
function ymdUTC(d) { return d.toISOString().slice(0, 10); }
function addDaysISO(s, n) { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ymdUTC(d); }
function prevWinISO(since, until) { const s = new Date(since + "T00:00:00Z"), u = new Date(until + "T00:00:00Z"); const len = Math.round((u - s) / 864e5) + 1; const pu = addDaysISO(since, -1); const ps = addDaysISO(pu, -(len - 1)); return [ps, pu]; }
async function buildSummary(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const out = { generatedAt: new Date().toISOString(), since, until };
  const [ps, pu] = prevWinISO(since, until); out.prevSince = ps; out.prevUntil = pu;
  // Marketing-Tagesdaten (Meta/Google/IFM) aus KV rohertrag_data
  let mk = {}; try { const raw = await env.KV.get("rohertrag_data"); if (raw) { const d = JSON.parse(raw); for (const r of (d.data || [])) mk[String(r[0])] = [+r[5] || 0, +r[6] || 0, +r[7] || 0]; } } catch (e) {}
  // Live-Werbeausgaben für HEUTE (Meta/Google/Affiliate) – überschreibt den 0-Wert aus dem Tages-Batch
  const live = await liveMarketing(env); out.mktStand = live.asOf; const lmk = live.days || {};
  // Bezahlte Bestellungen je Tag (0€ raus) aus KV nc_daily [pnew,pnewRevGross,pord,pcust]
  let pk = {}; try { const n = await env.KV.get("nc_daily"); if (n) { const nd = JSON.parse(n); for (const dd in nd) if (Array.isArray(nd[dd])) pk[dd] = +nd[dd][2] || 0; } } catch (e) {}
  async function series(a, b) {
    const rows = await sqlRows(env, token, `FROM sales SHOW net_sales, shipping_charges, taxes, orders, cost_of_goods_sold, sales_reversals TIMESERIES day SINCE ${a} UNTIL ${b}`);
    return rows.map(r => { const d = String(r.day).slice(0, 10); const lm = lmk[d], bm = mk[d] || [0, 0, 0]; const m = [(lm && lm[0] > 0 ? lm[0] : bm[0]), (lm && lm[1] > 0 ? lm[1] : bm[1]), (lm && lm[2] > 0 ? lm[2] : bm[2])]; return { d, net: r2(+r.net_sales || 0), ship: r2(+r.shipping_charges || 0), tax: r2(+r.taxes || 0), orders: +r.orders || 0, pord: pk[d] != null ? pk[d] : (+r.orders || 0), cogs: r2(+r.cost_of_goods_sold || 0), meta: r2(m[0]), goog: r2(m[1]), ifm: r2(m[2]), returns: r2(Math.abs(+r.sales_reversals || 0)) }; });
  }
  out.days = await series(since, until);
  out.prevDays = await series(ps, pu);
  const sum = arr => arr.reduce((a, x) => { for (const k of ["net", "ship", "tax", "orders", "pord", "cogs", "meta", "goog", "ifm", "returns"]) a[k] = (a[k] || 0) + x[k]; return a; }, {});
  out.prev = sum(out.prevDays);
  return out;
}

/* ---------------- Forecast (Weekly-Update aus dem Excel im Dashboard) ---------------- */
// 2025-Ist je Monat [Umsatz inkl. Versand, Meta, Google, IFM] — Basis für den Plan (× (1+Uplift))
// [umsatz(net+ship) 2025, meta, google, ifm, cogs 2025]
const FC_BASE = [
  [360442.17, 59556, 15593, 5328, 93195.69], [399291.40, 91437, 16495, 8204, 110413.97], [407411.58, 84369, 23385, 9931, 110818.33],
  [343332.25, 69084, 22240, 9776, 91562.92], [422725.24, 75049, 22970, 14792, 124644.85], [478216.71, 86248, 22465, 14736, 134726.34],
  [413477.96, 81507, 17807, 18602, 115973.10], [466921.41, 97981, 23946, 17131, 126357.74], [478109.50, 86992, 20946, 18889, 141701.16],
  [454461.80, 70502, 27467, 16734, 145053.64], [1079112.41, 166394, 51460, 45493, 370252.95], [679093.77, 110420, 41665, 23454, 216357.31]
];
const FC_MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
async function buildForecast(env) {
  const token = await env.KV.get("shopify_token");
  const cfg = await getConfig(env); const uplift = (cfg.uplift != null) ? +cfg.uplift : 0.20;
  const yst = isoDaysAgo(1); // Stand „bis gestern 23:59"
  // Jahr = laufendes Jahr (Can, 02.01.2027: Forecast auf 2027). Plan = Sandys Umsatzplan (pnl-plan.json), Basis = Vorjahres-Ist live.
  const Y = +yst.slice(0, 4), V = Y - 1;
  const ist = async (yr, bis) => {
    const u = {}, c = {}, m = {};
    try { const rows = await sqlRows(env, token, `FROM sales SHOW net_sales, shipping_charges, cost_of_goods_sold TIMESERIES month SINCE ${yr}-01-01 UNTIL ${bis}`); for (const r of rows) { const mi = new Date(String(r.month).slice(0, 10) + "T00:00:00Z").getUTCMonth(); u[mi] = (u[mi] || 0) + (+r.net_sales || 0) + (+r.shipping_charges || 0); c[mi] = (c[mi] || 0) + (+r.cost_of_goods_sold || 0); } } catch (e) {}
    try { const raw = await env.KV.get("rohertrag_data"); if (raw) { const d = JSON.parse(raw); for (const row of (d.data || [])) { const dt = String(row[0]); if (dt.slice(0, 4) !== String(yr) || dt > bis) continue; const mi = +dt.slice(5, 7) - 1; const a = m[mi] || (m[mi] = [0, 0, 0]); a[0] += +row[5] || 0; a[1] += +row[6] || 0; a[2] += +row[7] || 0; } } } catch (e) {}
    return { u, c, m };
  };
  const cur = await ist(Y, yst);
  let prev = null; try { const pc = await env.KV.get("fc_prev_" + V); if (pc) prev = JSON.parse(pc); } catch (e) {}
  if (!prev) { prev = await ist(V, V + "-12-31"); if (Object.keys(prev.u).length >= 12) await env.KV.put("fc_prev_" + V, JSON.stringify(prev), { expirationTtl: 30 * 86400 }); }
  let notes = {}; try { const n = await env.KV.get("forecast_notes"); if (n) notes = JSON.parse(n); } catch (e) {}
  const out = { generatedAt: new Date().toISOString(), uplift, year: Y, baseYear: V, planQuelle: "Sevio-Umsatzplan (Sandy)", throughDate: yst, months: [] };
  for (let mi = 0; mi < 12; mi++) {
    const key = Y + "-" + String(mi + 1).padStart(2, "0");
    const pm = (PNL.monate || {})[key] || null;
    const bm = prev.m[mi] || [0, 0, 0], bU = prev.u[mi] || 0, bC = prev.c[mi] || 0;
    let planU, planM, planG, planI, planC;
    if (pm && pm.umsatz > 0) { const P = pm.prozent || {}; planU = pm.umsatz; planM = planU * (P.meta_ads || 0) / 100; planG = planU * (P.google_ads || 0) / 100; planI = planU * (P.ifm_provision || 0) / 100; planC = pm.waren || 0; }
    else { planU = bU * (1 + uplift); planM = bU ? planU * bm[0] / bU : 0; planG = bU ? planU * bm[1] / bU : 0; planI = bU ? planU * bm[2] / bU : 0; planC = bU ? planU * bC / bU : 0; }
    const planMkt = planM + planG + planI;
    const im = cur.m[mi] || [0, 0, 0]; const istU = cur.u[mi] || 0, istM = im[0], istG = im[1], istI = im[2], istMkt = istM + istG + istI, istC = cur.c[mi] || 0;
    const base = { umsatz: r2(bU), meta: r2(bm[0]), goog: r2(bm[1]), ifm: r2(bm[2]), cogs: r2(bC) };
    out.months.push({
      mi, name: FC_MONTHS[mi], key, base, base2025: base,
      plan: { umsatz: r2(planU), meta: r2(planM), goog: r2(planG), ifm: r2(planI), mkt: r2(planMkt), mktPct: planU ? planMkt / planU : 0, cogs: r2(planC), cogsPct: planU ? planC / planU : 0, quelle: pm ? "sevio" : "uplift" },
      ist: { umsatz: r2(istU), meta: r2(istM), goog: r2(istG), ifm: r2(istI), mkt: r2(istMkt), mktPct: istU ? istMkt / istU : 0, cogs: r2(istC), cogsPct: istU ? istC / istU : 0, has: istU > 0 },
      growth: bU ? (istU - bU) / bU : 0, attain: planU ? istU / planU : 0,
      note: notes[key] || { why: "", loesung: "" }
    });
  }
  return out;
}

/* ---------------- EU-Overview (Nicht-DACH-Länder) ---------------- */
const DACH = new Set(["Germany", "Austria", "Switzerland"]);
const NORM_C = { "Czechia": "Czech Republic", "Türkiye": "Turkey", "Turkiye": "Turkey" };
const ISO2 = { GB: "United Kingdom", NL: "Netherlands", SE: "Sweden", FR: "France", BE: "Belgium", CZ: "Czech Republic", SI: "Slovenia", IT: "Italy", DK: "Denmark", SK: "Slovakia", HU: "Hungary", PL: "Poland", MT: "Malta", LT: "Lithuania", HR: "Croatia", LU: "Luxembourg", RO: "Romania", PT: "Portugal", FI: "Finland", NO: "Norway", BA: "Bosnia And Herzegovina", EE: "Estonia", ES: "Spain", IE: "Ireland", GR: "Greece", LV: "Latvia", BG: "Bulgaria", CY: "Cyprus", IS: "Iceland", LI: "Liechtenstein", RS: "Serbia", ME: "Montenegro", MK: "North Macedonia", AL: "Albania", XK: "Kosovo", DE: "Germany", AT: "Austria", CH: "Switzerland", US: "United States", CA: "Canada" };
async function metaCountrySpend(env, since, until) {
  if (!env.META_TOKEN || !env.META_ACCOUNT) return {};
  const acct = String(env.META_ACCOUNT).replace(/^act_/, "");
  const tr = encodeURIComponent(JSON.stringify({ since, until }));
  let url = `https://graph.facebook.com/v21.0/act_${acct}/insights?level=account&breakdowns=country&fields=spend&time_range=${tr}&limit=500&access_token=${env.META_TOKEN}`;
  const out = {};
  while (url) {
    const j = await (await fetch(url)).json();
    if (j.error) throw new Error(j.error.message || "meta country");
    for (const r of (j.data || [])) { const c = r.country; if (c) out[c] = (out[c] || 0) + (+r.spend || 0); }
    url = j.paging && j.paging.next ? j.paging.next : null;
  }
  for (const k in out) out[k] = r2(out[k]);
  return out;
}
async function buildEU(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const out = { generatedAt: new Date().toISOString(), since, until };
  const cty = {};
  const g = (c) => (cty[c] || (cty[c] = { c, net: 0, ship: 0, orders: 0, newc: 0, retc: 0, gross: 0, returns: 0, sessions: 0, completed: 0 }));
  try {
    const rows = await sqlRows(env, token, `FROM sales SHOW net_sales, shipping_charges, orders, new_customers, returning_customers, gross_sales, sales_reversals GROUP BY billing_country SINCE ${since} UNTIL ${until}`);
    for (const r of rows) { const c = r.billing_country || ""; if (!c || DACH.has(c)) continue; const o = g(c); o.net += +r.net_sales || 0; o.ship += +r.shipping_charges || 0; o.orders += +r.orders || 0; o.newc += +r.new_customers || 0; o.retc += +r.returning_customers || 0; o.gross += +r.gross_sales || 0; o.returns += Math.abs(+r.sales_reversals || 0); }
  } catch (e) {}
  try {
    const sr = await sqlRows(env, token, `FROM sessions SHOW sessions, sessions_that_completed_checkout GROUP BY session_country SINCE ${since} UNTIL ${until}`);
    for (const r of sr) { let c = r.session_country || ""; c = NORM_C[c] || c; if (!c || DACH.has(c)) continue; const o = g(c); o.sessions += +r.sessions || 0; o.completed += +r.sessions_that_completed_checkout || 0; }
  } catch (e) {}
  const list = Object.values(cty);
  const eu = list.reduce((a, x) => { for (const k of ["net", "ship", "orders", "newc", "retc", "gross", "returns", "sessions", "completed"]) a[k] += x[k]; return a; }, { net: 0, ship: 0, orders: 0, newc: 0, retc: 0, gross: 0, returns: 0, sessions: 0, completed: 0 });
  for (const k of ["net", "ship", "gross", "returns"]) eu[k] = r2(eu[k]);
  let cats = {};
  try { const cr = await sqlRows(env, token, `FROM sales SHOW net_sales WHERE billing_country NOT IN ('Germany','Austria','Switzerland') GROUP BY product_type ORDER BY net_sales DESC LIMIT 40 SINCE ${since} UNTIL ${until}`); for (const r of cr) cats[r.product_type] = r2(+r.net_sales || 0); } catch (e) { out.catsErr = String(e && e.message || e); }
  let metaEuSpend = 0; try { const camps = await metaCampaigns(env, since, until); metaEuSpend = camps.filter(c => /^EU/i.test(c.name)).reduce((a, c) => a + c.spend, 0); } catch (e) {}
  // Ad-Spend je Land (Meta breakdowns=country, alle Kampagnen)
  let byC = {}; let euSpendCty = 0;
  try { byC = await metaCountrySpend(env, since, until); for (const iso in byC) { if (["DE", "AT", "CH"].includes(iso)) continue; euSpendCty += byC[iso]; const nm = ISO2[iso]; if (nm && cty[nm]) cty[nm].spend = byC[iso]; } } catch (e) { out.metaCtyErr = String(e && e.message || e); }
  out.eu = eu;
  out.countries = list.filter(x => x.net > 0 || x.sessions > 0).map(x => ({ c: x.c, net: r2(x.net), ship: r2(x.ship), orders: x.orders, newc: x.newc, retc: x.retc, returns: r2(x.returns), sessions: x.sessions, completed: x.completed, spend: r2(x.spend || 0) })).sort((a, b) => b.net - a.net);
  out.cats = cats; out.metaEuSpend = r2(metaEuSpend); out.metaEuSpendCty = r2(euSpendCty); out.marge = 1 / 1.85;
  return out;
}

/* ---------------- Marketing-Cockpit (Shopify + Meta/Google Kampagnen) ---------------- */
async function buildCockpit(env, since, until) {
  const token = await env.KV.get("shopify_token");
  const out = { generatedAt: new Date().toISOString(), since, until };
  try { const sr = await sqlRows(env, token, `FROM sales SHOW net_sales, gross_sales, orders, shipping_charges, cost_of_goods_sold SINCE ${since} UNTIL ${until}`); const r = sr[0] || {}; out.scal = { net: +r.net_sales || 0, gross: +r.gross_sales || 0, orders: +r.orders || 0, ship: +r.shipping_charges || 0, cogs: +r.cost_of_goods_sold || 0 }; } catch (e) { out.scal = { net: 0, gross: 0, orders: 0, ship: 0, cogs: 0 }; }
  try { const pr = await sqlRows(env, token, `FROM sales SHOW net_sales GROUP BY product_type ORDER BY net_sales DESC LIMIT 60 SINCE ${since} UNTIL ${until}`); const pt = {}; for (const r of pr) pt[r.product_type] = +r.net_sales || 0; out.pt = pt; } catch (e) { out.pt = {}; }
  try { const rr = await sqlRows(env, token, `FROM sales SHOW net_sales GROUP BY billing_country SINCE ${since} UNTIL ${until}`); const reg = {}; for (const r of rr) reg[r.billing_country] = +r.net_sales || 0; out.reg = reg; } catch (e) { out.reg = {}; }
  out.metaTotal = 0; out.camps = []; out.metaErr = null;
  try { out.metaTotal = await metaAccountSpend(env, since, until); out.camps = await metaCampaigns(env, since, until); } catch (e) { out.metaErr = String(e && e.message || e); }
  out.google = []; out.gErr = null;
  try { out.google = await googleCampaigns(env, since, until); } catch (e) { out.gErr = String(e && e.message || e); }
  try { out.month = await cockpitMonth(env, token); } catch (e) { out.month = null; }
  // Zeitraum-Gewinn-Bausteine: Affiliate-Ist (IFM) + Gratis-PR für das gewählte Fenster
  out.ifm = 0;
  try { const raw = await env.KV.get("rohertrag_data"); if (raw) { const d = JSON.parse(raw); for (const row of (d.data || [])) { if (String(row[0]) >= since && String(row[0]) <= until) out.ifm += (+row[7] || 0); } out.ifm = r2(out.ifm); } } catch (e) {}
  out.freePrRetail = 0; out.freePrUnits = 0; out.freePrCost = 0;
  try { const rows = await sqlRows(env, token, `FROM sales SHOW gross_sales, net_sales, net_items_sold, cost_of_goods_sold GROUP BY discount_name SINCE ${since} UNTIL ${until}`); for (const r of rows) { const g = +r.gross_sales || 0, n = +r.net_sales || 0, u = +r.net_items_sold || 0; if (g > 0 && n <= g * 0.02) { out.freePrRetail += g; out.freePrUnits += u; out.freePrCost += Math.abs(+r.cost_of_goods_sold || 0); } } out.freePrRetail = r2(out.freePrRetail); out.freePrCost = r2(out.freePrCost); } catch (e) {}
  // Bezahlte Bestellungen (0€-Orders raus) aus nc_daily [pnew,pnewRevGross,pord,pcust]
  try {
    const n = await env.KV.get("nc_daily");
    if (n) { const nd = JSON.parse(n); let po = 0, hit = 0;
      for (const d in nd) { if (d >= since && d <= until && Array.isArray(nd[d])) { po += (+nd[d][2] || 0); hit++; } }
      out.paidOrders = po; out.paidDays = hit;
    }
  } catch (e) {}
  return out;
}
async function metaAccountSpend(env, since, until) { const m = await fetchMeta(env, since, until); let s = 0; for (const k in m) s += m[k]; return r2(s); }
async function metaCampaigns(env, since, until) {
  const acct = String(env.META_ACCOUNT).replace(/^act_/, "");
  const tr = encodeURIComponent(JSON.stringify({ since, until }));
  let url = `https://graph.facebook.com/v21.0/act_${acct}/insights?level=campaign&fields=campaign_name,spend,purchase_roas&time_range=${tr}&limit=200&access_token=${env.META_TOKEN}`;
  const out = []; let guard = 0;
  while (url && guard++ < 10) {
    const j = await (await fetch(url)).json();
    if (j.error) throw new Error("Meta camp: " + j.error.message);
    for (const r of (j.data || [])) { const spend = +r.spend || 0; const roas = (Array.isArray(r.purchase_roas) && r.purchase_roas[0]) ? +r.purchase_roas[0].value || 0 : 0; if (spend > 0) out.push({ name: r.campaign_name || "", spend: r2(spend), roas: r4(roas) }); }
    url = j.paging && j.paging.next ? j.paging.next : null;
  }
  return out;
}
async function googleCampaigns(env, since, until) {
  if (!(env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_DEV_TOKEN)) return [];
  const at = await googleAccessToken(env);
  const cid = String(env.GOOGLE_CUSTOMER_ID).replace(/-/g, "");
  const query = `SELECT campaign.name, metrics.cost_micros, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}'`;
  const arr = await gadsSearchStream(env, cid, gadsHeaders(env, at), query);
  const agg = {}; const chunks = Array.isArray(arr) ? arr : [arr];
  for (const ch of chunks) for (const r of (ch.results || [])) { const name = (r.campaign && r.campaign.name) || ""; const cost = (+((r.metrics && r.metrics.costMicros) || 0)) / 1e6; const cv = +((r.metrics && r.metrics.conversionsValue) || 0); if (!agg[name]) agg[name] = [0, 0]; agg[name][0] += cost; agg[name][1] += cv; }
  return Object.keys(agg).map(name => ({ name, cost: r2(agg[name][0]), cv: r2(agg[name][1]) })).filter(x => x.cost > 0);
}
async function cockpitMonth(env, token) {
  const now = new Date(); const y = now.getUTCFullYear(), m = now.getUTCMonth();
  const monthStart = `${y}-${String(m + 1).padStart(2, "0")}-01`;
  let until = isoDaysAgo(1); if (until < monthStart) until = monthStart;
  const sr = await sqlRows(env, token, `FROM sales SHOW net_sales, shipping_charges, orders, cost_of_goods_sold SINCE ${monthStart} UNTIL ${until}`);
  const r = sr[0] || {}; const net = +r.net_sales || 0, ship = +r.shipping_charges || 0, orders = +r.orders || 0, cogs = +r.cost_of_goods_sold || 0;
  let spend = 0;
  try { const mm = await fetchMeta(env, monthStart, until); for (const k in mm) spend += mm[k]; } catch (e) {}
  try { const gg = await googleCampaigns(env, monthStart, until); for (const x of gg) spend += x.cost; } catch (e) {}
  // Ist-Affiliate (GoAffPro/IFM) aus KV rohertrag_data (Feld-Index 7), Monat aufsummiert
  let ifm = 0;
  try { const raw = await env.KV.get("rohertrag_data"); if (raw) { const d = JSON.parse(raw); for (const row of (d.data || [])) { if (String(row[0]) >= monthStart && String(row[0]) <= until) ifm += (+row[7] || 0); } } } catch (e) {}
  // Gratis-PR/Kooperation: Codes, die (fast) 100% rabattieren -> Warenwert (Brutto) & Einheiten
  let freePrRetail = 0, freePrUnits = 0;
  try {
    const rows = await sqlRows(env, token, `FROM sales SHOW gross_sales, net_sales, net_items_sold GROUP BY discount_name SINCE ${monthStart} UNTIL ${until}`);
    for (const r of rows) { const g = +r.gross_sales || 0, n = +r.net_sales || 0, u = +r.net_items_sold || 0; if (g > 0 && n <= g * 0.02) { freePrRetail += g; freePrUnits += u; } }
  } catch (e) {}
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const daysElapsed = Number(until.slice(8, 10));
  return { net: r2(net), ship: r2(ship), orders, cogs: r2(cogs), spend: r2(spend), ifm: r2(ifm), freePrRetail: r2(freePrRetail), freePrUnits, daysElapsed, daysInMonth };
}

/* ---------------- Creative-Cockpit (Meta Ad-Level + Thumbnails) ---------------- */
// Break-even-ROAS (Meta, brutto) = Portfolio Juli-Ist 1,85 × 1,19 ≈ 2,20 (auf der Seite ueberschreibbar)
const CRE_BE_ROAS = 2.20;

function isoDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

async function getCreatives(env, since, until, nocache, ctx) {
  if (!env.META_TOKEN || !env.META_ACCOUNT) return { error: "META_TOKEN/META_ACCOUNT fehlen im Worker" };
  // Standardzeitraum: letzte 7 volle Tage
  until = (until && /^\d{4}-\d{2}-\d{2}$/.test(until)) ? until : isoDaysAgo(1);
  since = (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) ? since : isoDaysAgo(7);
  const key = `cre:${since}:${until}`;
  // Cache-first (stale-while-revalidate): sofort liefern, im Hintergrund erneuern
  if (!nocache) {
    try {
      const c = await env.KV.get(key);
      if (c) {
        const o = JSON.parse(c);
        const age = Date.now() - Date.parse(o.generatedAt || 0);
        if (age > 15 * 60 * 1000 && ctx) { o.stale = true; ctx.waitUntil(buildAndStore(env, since, until, key)); }
        o.cache = true;
        return o;
      }
    } catch (e) {}
  }
  // Kein Cache (oder fresh=1): jetzt bauen. Thumbnails nur aus KV -> schnell; fehlende im Hintergrund nachladen.
  const out = await buildAndStore(env, since, until, key, ctx);
  return out;
}

async function buildAndStore(env, since, until, key, ctx) {
  const out = await fetchCreatives(env, since, until);
  if (!ctx) {
    // Cron/kalt-synchron: Thumbnails jetzt nachladen und erneut anheften -> gespeicherter Payload enthaelt Bilder
    await warmThumbs(env, out.ads);
    for (const a of out.ads) { const t = await getThumbCached(env, a.id); a.thumb = t.url; a.type = t.type; if (t.fmt) a.fmt = t.fmt; a.link = t.link || ""; a.linkType = t.linkType || ""; }
  }
  try { await env.KV.put(key, JSON.stringify(out), { expirationTtl: 21600 }); } catch (e) {}
  if (ctx) ctx.waitUntil(warmThumbs(env, out.ads));  // Hintergrund-Nachladen, ueberlebt die Antwort
  return out;
}

const sumArr = (a) => { if (a == null) return 0; if (typeof a === "number") return a; if (!Array.isArray(a)) return +a || 0; let v = 0; for (const x of a) v += +x.value || 0; return v; };
const pickAct = (arr, types) => { if (!Array.isArray(arr)) return 0; let v = 0; for (const a of arr) if (types.includes(a.action_type)) v = Math.max(v, +a.value || 0); return v; };
const PURCH = ["purchase", "omni_purchase", "offsite_conversion.fb_pixel_purchase"];

async function fetchCreatives(env, since, until) {
  const acct = String(env.META_ACCOUNT).replace(/^act_/, "");
  const tr = encodeURIComponent(JSON.stringify({ since, until }));
  const fields = [
    "ad_id", "ad_name", "adset_name", "campaign_name", "spend", "purchase_roas",
    "action_values", "actions", "impressions", "clicks", "inline_link_click_ctr", "ctr",
    "video_thruplay_watched_actions", "video_continuous_2_sec_watched_actions",
    "video_play_actions", "video_p100_watched_actions"
  ].join(",");
  let url = `https://graph.facebook.com/v21.0/act_${acct}/insights?level=ad&fields=${fields}&time_range=${tr}&limit=400&access_token=${env.META_TOKEN}`;
  const rows = [];
  let guard = 0;
  while (url && guard++ < 15) {
    const j = await (await fetch(url)).json();
    if (j.error) throw new Error("Meta insights: " + j.error.message);
    for (const r of (j.data || [])) rows.push(r);
    url = j.paging && j.paging.next ? j.paging.next : null;
  }
  let ads = rows.map(r => {
    const spend = +r.spend || 0;
    const roas = (Array.isArray(r.purchase_roas) && r.purchase_roas[0]) ? +r.purchase_roas[0].value || 0 : 0;
    const purch = pickAct(r.actions, PURCH);
    const rev = pickAct(r.action_values, PURCH) || spend * roas;
    const imp = +r.impressions || 0, clk = +r.clicks || 0;
    const vv3 = pickAct(r.actions, ["video_view"]);           // 3-Sek-Video-Views (Hook)
    const thru = sumArr(r.video_thruplay_watched_actions);
    const vplay = sumArr(r.video_play_actions);
    const p100 = sumArr(r.video_p100_watched_actions);
    return {
      id: r.ad_id, name: r.ad_name || "", campaign: r.campaign_name || "", adset: r.adset_name || "",
      _nameMarked: /(^|[_\- ])(VID|PIC|IMG|IMAGE|STATIC|CAROUSEL|GIF)/.test((r.ad_name || "").toUpperCase()),
      fmt: /(^|[_\- ])(VID|VIDEO)/.test((r.ad_name || "").toUpperCase())    // Namens-Konvention ist massgeblich (VID_=Video)
        ? "video"
        : (/(^|[_\- ])(PIC|IMG|IMAGE|STATIC|CAROUSEL|GIF)/.test((r.ad_name || "").toUpperCase())
            ? "image"
            : (vplay > 0 || thru > 0 ? "video" : "image")),   // ohne Namens-Marker: Insights, sonst Creative-Typ (KV)
      spend: r2(spend), rev: r2(rev), roas: r4(roas), purch,
      imp, clk, ctr: r4(+r.ctr || 0), linkctr: r4(+r.inline_link_click_ctr || 0),
      _vv3: vv3, _thru: thru, _vplay: vplay, _p100: p100,
      hook: null, hold: null, compl: null, thumb: "", type: "", link: "", linkType: ""
    };
  });
  ads = ads.filter(a => a.spend > 0);
  ads.sort((a, b) => b.spend - a.spend);
  ads = ads.slice(0, 300);
  // Thumbnails + Creative-Typ NUR aus KV lesen (parallel, keine Graph-Subrequests hier) – Nachladen passiert im Hintergrund (warmThumbs)
  const thumbs = await Promise.all(ads.map(a => getThumbCached(env, a.id)));
  ads.forEach((a, i) => {
    a.thumb = thumbs[i].url;
    a.link = thumbs[i].link || ""; a.linkType = thumbs[i].linkType || "";
    if (!a._nameMarked && thumbs[i].fmt) a.fmt = thumbs[i].fmt;   // KV-Creative-Typ nur, wenn der Name kein VID/PIC-Marker hat
    delete a._nameMarked;
    const vid = a.fmt === "video";
    a.hook  = (vid && a.imp)   ? r4(a._vv3 / a.imp * 100)   : null; // Thumbstop/Hook-Rate
    a.hold  = (vid && a.imp)   ? r4(a._thru / a.imp * 100)  : null; // ThruPlay-Rate
    a.compl = (vid && a._vplay)? r4(a._p100 / a._vplay * 100): null; // Durchsehrate
    delete a._vv3; delete a._thru; delete a._vplay; delete a._p100;
  });
  return { generatedAt: new Date().toISOString(), since, until, breakevenRoas: CRE_BE_ROAS, count: ads.length, ads };
}

async function getThumbCached(env, id) {
  try { const c = await env.KV.get(`thumb:${id}`); if (c) { const o = JSON.parse(c); return { url: o.url || "", type: o.type || "", fmt: o.fmt || "", link: o.link || "", linkType: o.linkType || "", ts: o.ts || 0 }; } } catch (e) {}
  return { url: "", type: "", fmt: "", link: "", linkType: "", ts: 0 };
}

// Fehlende/veraltete Thumbnails per Graph nachladen und in KV ablegen (Hintergrund via waitUntil).
// Holt das Creative-Node mit thumbnail_width/height=600 -> scharfe 600px statt 64px. 1 Call/Ad.
// ads: Array von {id, cid}. Key = thumb:{ad_id}.
async function warmThumbs(env, ads, force) {
  let budget = 120;  // bis zu 2 Calls je Ad (Creative-Node + sized Thumbnail) -> ~60 Ads/Aufruf, unter Subrequest-Limit
  for (const a of ads) {
    if (budget <= 1) break;
    const cur = await getThumbCached(env, a.id);
    // frisch genug nur, wenn Bild, Format UND Link schon im KV liegen (sonst nachladen, damit Felder ergaenzt werden)
    if (!force && cur.url && cur.fmt && cur.link && (Date.now() - cur.ts < 20 * 3600 * 1000)) continue;
    budget -= 2;
    try {
      // Nur robuste, universell gueltige Felder abfragen (schwere/typspezifische Felder lassen die ganze Creative-Expansion fehlschlagen)
      const j1 = await (await fetch(`https://graph.facebook.com/v21.0/${a.id}?fields=preview_shareable_link,creative{id,object_type,video_id,instagram_permalink_url,effective_object_story_id}&access_token=${env.META_TOKEN}`)).json();
      const cr = j1 && j1.creative ? j1.creative : null;
      const cid = cr ? cr.id : "";
      if (!cid) continue;
      // Format: Namens-Konvention ist massgeblich, Creative-object_type nur als Rueckfall
      let fmt = "";
      const nm2 = (a.name || "").toUpperCase();
      if (/(^|[_\- ])(VID|VIDEO)/.test(nm2)) fmt = "video";
      else if (/(^|[_\- ])(PIC|IMG|IMAGE|STATIC|CAROUSEL|GIF)/.test(nm2)) fmt = "image";
      else if (cr.object_type === "VIDEO" || cr.video_id) fmt = "video";
      else fmt = "image";
      // Link zum echten Creative (fuer Grafik): oeffentlicher IG-Permalink > direkter Video-Stream > FB-Post > Bild > Meta-Vorschau
      let link = cr.instagram_permalink_url || "", linkType = link ? "ig" : "";
      if (!link && cr.video_id) {
        try {
          const vj = await (await fetch(`https://graph.facebook.com/v21.0/${cr.video_id}?fields=source,permalink_url&access_token=${env.META_TOKEN}`)).json();
          if (vj && vj.source) { link = vj.source; linkType = "mp4"; }                       // direkter mp4-Stream, spielt im Browser
          else if (vj && vj.permalink_url) { link = (vj.permalink_url.startsWith("http") ? vj.permalink_url : "https://www.facebook.com" + vj.permalink_url); linkType = "fb"; }
        } catch (e) {}
      }
      if (!link && cr.effective_object_story_id) { link = "https://www.facebook.com/" + cr.effective_object_story_id; linkType = "fb"; }
      const j2 = await (await fetch(`https://graph.facebook.com/v21.0/${cid}?fields=thumbnail_url&thumbnail_width=600&thumbnail_height=600&access_token=${env.META_TOKEN}`)).json();
      const url = (j2 && j2.thumbnail_url) ? j2.thumbnail_url : (cur.url || "");
      if (!link && fmt === "image" && url) { link = url; linkType = "img"; }                    // Bild in voller Vorschaugroesse oeffnen
      if (!link && j1.preview_shareable_link) { link = j1.preview_shareable_link; linkType = "preview"; }  // spielt auch Videos
      if (!link && url) { link = url; linkType = "img"; }                                        // absoluter Notnagel: Standbild
      if (url || fmt || link) { try { await env.KV.put(`thumb:${a.id}`, JSON.stringify({ url, fmt: fmt || cur.fmt || "", link: link || cur.link || "", linkType: linkType || cur.linkType || "", ts: Date.now() }), { expirationTtl: 3 * 86400 }); } catch (e) {} }
    } catch (e) {}
  }
}
