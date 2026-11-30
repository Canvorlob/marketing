import { berlinDate, json, readCache, rejectUnlessGet, writeCache } from "./http.ts";
import { shiftDate } from "./meta-insights.ts";
import { ShopifyQueryError, shopifyMessage, shopifyQlAll, type ShopifyEnv, type ShopifyRow } from "./shopify.ts";

export const REICHWEITE_PATH = "/lager/reichweite.json";
const CACHE_PREFIX = "lrw:";
const WINDOW_DAYS = 28;

export interface StockVariant {
  sku: string;
  productTitle: string;
  productType: string;
  onHand: number;
  sold28: number;
  daysOfCover: number | null;
}

/** Bestand und Netto-Absatz der letzten 28 Kalendertage Europe/Berlin. */
export async function handleReichweite(request: Request, env: ShopifyEnv, now: () => number = Date.now): Promise<Response> {
  const rejected = rejectUnlessGet(request);
  if (rejected) return rejected;
  const until = berlinDate(now());
  const since = shiftDate(until, -(WINDOW_DAYS - 1));
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  const key = `${CACHE_PREFIX}v1:${since}:${until}`;
  if (!fresh) {
    const cached = await readCache(env, key);
    if (cached) return json(JSON.parse(cached) as { variants: StockVariant[] }, 200);
  }
  try {
    const [stock, sold] = await Promise.all([
      shopifyQlAll(env, `FROM inventory SHOW ending_inventory_units WHERE inventory_is_tracked = true GROUP BY product_variant_sku, product_title, product_type SINCE ${until} UNTIL ${until}`),
      shopifyQlAll(env, `FROM sales SHOW net_items_sold GROUP BY product_variant_sku, product_title, product_type SINCE ${since} UNTIL ${until}`),
    ]);
    const body = { variants: assembleStock(stock, sold) };
    await writeCache(env, key, JSON.stringify(body));
    return json(body, 200);
  } catch (error) {
    if (error instanceof ShopifyQueryError) return json({ error: error.message, status: error.status }, error.status);
    console.error(JSON.stringify({ message: "reichweite failed" }));
    return json({ error: shopifyMessage(error), status: 500 }, 500);
  }
}

export function assembleStock(stockRows: ShopifyRow[], soldRows: ShopifyRow[]): StockVariant[] {
  const variants = new Map<string, { sku: string; productTitle: string; productType: string; onHand: number; sold28: number }>();
  const ensure = (row: ShopifyRow) => {
    const sku = text(row.product_variant_sku) ?? "";
    const productTitle = text(row.product_title) ?? "";
    const productType = text(row.product_type) ?? "";
    const key = `${sku}\u0000${productTitle}\u0000${productType}`;
    const found = variants.get(key);
    if (found) return found;
    const created = { sku, productTitle, productType, onHand: 0, sold28: 0 };
    variants.set(key, created);
    return created;
  };
  for (const row of stockRows) ensure(row).onHand += number(row.ending_inventory_units);
  for (const row of soldRows) ensure(row).sold28 += number(row.net_items_sold);
  return [...variants.values()].map((variant) => {
    const onHand = round4(variant.onHand);
    const sold28 = round4(variant.sold28);
    return {
      sku: variant.sku,
      productTitle: variant.productTitle,
      productType: variant.productType,
      onHand,
      sold28,
      daysOfCover: sold28 > 0 ? round1((onHand * WINDOW_DAYS) / sold28) : null,
    };
  }).sort((a, b) => a.sku.localeCompare(b.sku) || a.productTitle.localeCompare(b.productTitle));
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e4) / 1e4;
}

function round1(value: number): number {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}
