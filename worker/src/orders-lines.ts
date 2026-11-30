import { berlinDate, isRange, json, readCache, readDateRange, rejectUnlessGet, writeCache } from "./http.ts";
import { inclusiveDays, shiftDate } from "./meta-insights.ts";
import { ShopifyQueryError, shopifyMessage, shopifyQlAll, type ShopifyEnv, type ShopifyRow } from "./shopify.ts";

export const ORDERS_PATH = "/orders/lines.json";
export const ORDER_BUDGET_MS = 20_000;
const CACHE_PREFIX = "ords:";
const OPEN_DAY_TTL_SEC = 15 * 60;
const CLOSED_DAY_TTL_SEC = 14 * 24 * 60 * 60;

export interface OrderLine {
  productType: string;
  net: number;
  quantity: number;
  unitCost: number | null;
}

export interface OrderRecord {
  id: string;
  net: number;
  customerId: string | null;
  lines: OrderLine[];
}

/**
 * Bestellzeilen aus ShopifyQL `sales`, derselben Quelle wie der Rohertrag.
 * Netto ist `net_sales`. unitCost ist `cost_of_goods_sold / net_items_sold`,
 * und null, wenn kein Einkaufspreis gebucht ist.
 */
export async function handleOrderLines(request: Request, env: ShopifyEnv, now: () => number = Date.now): Promise<Response> {
  const rejected = rejectUnlessGet(request);
  if (rejected) return rejected;
  const range = readDateRange(new URL(request.url), { defaultDays: 30, now: now() });
  if (!isRange(range)) return range;
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  try {
    const loaded = await loadOrders(env, range.since, range.until, berlinDate(now()), fresh, now);
    if (loaded.delivered === 0) {
      return json({
        error: "Kein Bestelltag konnte geladen werden.",
        status: 502,
        missingDays: loaded.missingDays,
        partial: true,
      }, 502);
    }
    return json({ orders: loaded.orders, missingDays: loaded.missingDays, partial: loaded.missingDays.length > 0 }, 200);
  } catch (error) {
    if (error instanceof ShopifyQueryError) return json({ error: error.message, status: error.status }, error.status);
    console.error(JSON.stringify({ message: "orders lines failed" }));
    return json({ error: shopifyMessage(error), status: 500 }, 500);
  }
}

async function loadOrders(
  env: ShopifyEnv,
  since: string,
  until: string,
  today: string,
  fresh: boolean,
  now: () => number,
): Promise<{ orders: OrderRecord[]; missingDays: string[]; delivered: number }> {
  const started = now();
  const allow = () => now() - started < ORDER_BUDGET_MS;
  const days = eachDay(since, until);
  let withCustomer = true;
  const rows: ShopifyRow[] = [];
  const missingDays: string[] = [];
  let delivered = 0;
  for (const day of days) {
    try {
      const window = await loadDay(env, day, withCustomer, today, fresh, allow);
      rows.push(...window.rows);
      if (window.missing.length === 0) delivered += 1;
      else missingDays.push(...window.missing);
    } catch (error) {
      if (isCustomerColumn(error) && withCustomer) {
        withCustomer = false;
        try {
          const window = await loadDay(env, day, false, today, fresh, allow);
          rows.push(...window.rows);
          if (window.missing.length === 0) delivered += 1;
          else missingDays.push(...window.missing);
          continue;
        } catch {
          missingDays.push(day);
          continue;
        }
      }
      missingDays.push(day);
    }
  }
  return { orders: assembleOrders(rows, withCustomer), missingDays, delivered };
}

async function loadDay(
  env: ShopifyEnv,
  day: string,
  withCustomer: boolean,
  today: string,
  fresh: boolean,
  allow: () => boolean,
): Promise<{ rows: ShopifyRow[]; missing: string[] }> {
  const key = `${CACHE_PREFIX}v2:${withCustomer ? "c" : "n"}:${day}`;
  if (!fresh) {
    const cached = await readCache(env, key);
    if (cached) return JSON.parse(cached) as { rows: ShopifyRow[]; missing: string[] };
  }
  if (!allow()) return { rows: [], missing: [day] };
  const window = await fetchOrderWindow(env, day, day, withCustomer, allow);
  if (window.missing.length === 0) {
    await writeCache(env, key, JSON.stringify(window), day < today ? CLOSED_DAY_TTL_SEC : OPEN_DAY_TTL_SEC);
  }
  return window;
}

/** Holt ein Fenster. Ist es unvollständig, wird es halbiert, bis ein Tag fehlt. */
export async function fetchOrderWindow(
  env: ShopifyEnv,
  since: string,
  until: string,
  withCustomer: boolean,
  allow: () => boolean = () => true,
): Promise<{ rows: ShopifyRow[]; missing: string[] }> {
  if (!allow()) return { rows: [], missing: eachDay(since, until) };
  try {
    const rows = await shopifyQlAll(env, salesQuery(since, until, withCustomer));
    return { rows, missing: [] };
  } catch (error) {
    if (!isIncomplete(error)) throw error;
    if (since < until) {
      const leftCount = Math.max(1, Math.floor(inclusiveDays(since, until) / 2));
      const mid = shiftDate(since, leftCount - 1);
      const rightStart = shiftDate(mid, 1);
      const left = await fetchOrderWindow(env, since, mid, withCustomer, allow);
      const right = rightStart <= until ? await fetchOrderWindow(env, rightStart, until, withCustomer, allow) : { rows: [], missing: [] };
      return { rows: [...left.rows, ...right.rows], missing: [...left.missing, ...right.missing] };
    }
    return halveDay(env, since, withCustomer, allow);
  }
}

async function halveDay(
  env: ShopifyEnv,
  day: string,
  withCustomer: boolean,
  allow: () => boolean,
): Promise<{ rows: ShopifyRow[]; missing: string[] }> {
  const halves: Array<"am" | "pm"> = ["am", "pm"];
  const rows: ShopifyRow[] = [];
  let failed = false;
  for (const half of halves) {
    if (!allow()) return { rows, missing: [day] };
    try {
      rows.push(...await shopifyQlAll(env, salesQuery(day, day, withCustomer, half)));
    } catch (error) {
      if (error instanceof ShopifyQueryError && (error.status === 400 || isIncomplete(error))) {
        failed = true;
        continue;
      }
      throw error;
    }
  }
  return failed ? { rows, missing: [day] } : { rows, missing: [] };
}

function salesQuery(since: string, until: string, withCustomer: boolean, half?: "am" | "pm"): string {
  const dimensions = withCustomer ? "order_id, customer_id, product_type" : "order_id, product_type";
  const where = half === "am"
    ? ` WHERE hour >= '${since}T00:00:00' AND hour < '${since}T12:00:00'`
    : half === "pm"
      ? ` WHERE hour >= '${since}T12:00:00' AND hour < '${shiftDate(since, 1)}T00:00:00'`
      : "";
  return `FROM sales SHOW net_sales, net_items_sold, cost_of_goods_sold${where} GROUP BY ${dimensions} SINCE ${since} UNTIL ${until}`;
}

function eachDay(since: string, until: string): string[] {
  const days: string[] = [];
  let cursor = since;
  while (cursor <= until && days.length <= 400) {
    days.push(cursor);
    cursor = shiftDate(cursor, 1);
  }
  return days;
}

function isIncomplete(error: unknown): boolean {
  return error instanceof ShopifyQueryError && /unvollstaendig/i.test(error.message);
}

function isCustomerColumn(error: unknown): boolean {
  return error instanceof ShopifyQueryError && error.status === 400 && /customer_id/i.test(error.message);
}

export function assembleOrders(rows: ShopifyRow[], withCustomer: boolean): OrderRecord[] {
  const orders = new Map<string, { customerId: string | null; lines: Map<string, { net: number; quantity: number; cogs: number; cost: boolean }> }>();
  for (const row of rows) {
    const id = plainId(row.order_id);
    if (!id) continue;
    let order = orders.get(id);
    if (!order) {
      order = { customerId: null, lines: new Map() };
      orders.set(id, order);
    }
    if (withCustomer && order.customerId == null) order.customerId = plainId(row.customer_id);
    const productType = text(row.product_type) ?? "";
    const line = order.lines.get(productType) ?? { net: 0, quantity: 0, cogs: 0, cost: false };
    line.net += number(row.net_sales);
    line.quantity += number(row.net_items_sold);
    const cogs = number(row.cost_of_goods_sold);
    if (cogs > 0) {
      line.cogs += cogs;
      line.cost = true;
    }
    order.lines.set(productType, line);
  }
  return [...orders.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([id, order]) => {
    const lines = [...order.lines.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([productType, line]) => ({
      productType,
      net: round2(line.net),
      quantity: round4(line.quantity),
      unitCost: line.cost && line.quantity > 0 ? round2(line.cogs / line.quantity) : null,
    }));
    return {
      id,
      net: round2(lines.reduce((sum, line) => sum + line.net, 0)),
      customerId: order.customerId,
      lines,
    };
  });
}

function plainId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const gid = /^gid:\/\/shopify\/(?:Order|Customer)\/(\d+)$/.exec(trimmed);
  return gid ? gid[1] : trimmed;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e4) / 1e4;
}
