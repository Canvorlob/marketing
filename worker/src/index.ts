import legacy from "../worker.js";
import { REICHWEITE_PATH, handleReichweite } from "./lager-reichweite.ts";
import { ACTIVITIES_PATH, ADS_PATH, handleActivities, handleAds } from "./meta-catalog.ts";
import { META_PATH, handleMetaInsights, type MetaEnv } from "./meta-insights.ts";
import { ORDERS_PATH, handleOrderLines } from "./orders-lines.ts";
import type { ShopifyEnv } from "./shopify.ts";
import { authorizeRead, configuredReadKey, isProtectedRead, markAuthDisabled, preflight, unauthorized } from "./upstream-auth.ts";

/**
 * Thin entrypoint. Protected reads are gated here. Every other request,
 * including the cron trigger, is passed to the deployed bundle unchanged.
 */

interface Env extends MetaEnv, ShopifyEnv {
  UPSTREAM_READ_KEY?: string;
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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!isProtectedRead(url.pathname)) return legacy.fetch(request, env, ctx);
    if (request.method === "OPTIONS") return preflight(configuredReadKey(env) == null);
    const gate = await authorizeRead(request, env);
    if (gate === "deny") return unauthorized();
    const response = await route(request, env, ctx);
    if (gate === "disabled") return markAuthDisabled(response);
    return response;
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await legacy.scheduled(controller, env, ctx);
  },
};
