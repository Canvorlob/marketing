export interface ShopifyEnv {
  KV: KVNamespace;
  SHOPIFY_SHOP?: string;
  SHOPIFY_API_VERSION?: string;
}

export class ShopifyQueryError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ShopifyQueryError";
    this.status = status;
  }
}

export type ShopifyRow = Record<string, unknown>;

const PAGE_SIZE = 1000;
const PAGE_CAP = 40;

export async function shopifyQlAll(env: ShopifyEnv, queryWithoutLimit: string): Promise<ShopifyRow[]> {
  const cap = pageCap(env);
  const rows: ShopifyRow[] = [];
  for (let page = 0; page < cap; page += 1) {
    const offset = page * PAGE_SIZE;
    const chunk = await shopifyQl(env, `${queryWithoutLimit} LIMIT ${PAGE_SIZE} OFFSET ${offset}`);
    rows.push(...chunk);
    if (chunk.length < PAGE_SIZE) return rows;
  }
  throw new ShopifyQueryError("ShopifyQL-Ergebnis ist unvollstaendig.", 502);
}

export async function shopifyQl(env: ShopifyEnv, ql: string): Promise<ShopifyRow[]> {
  const token = (await env.KV.get("shopify_token"))?.trim() ?? "";
  const shop = env.SHOPIFY_SHOP?.trim() ?? "";
  if (!token || !shop) throw new ShopifyQueryError("Shopify nicht installiert", 503);
  const version = env.SHOPIFY_API_VERSION?.trim() || "2026-07";
  let response: Response;
  try {
    response = await fetch(`https://${shop}.myshopify.com/admin/api/${version}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({
        query: `{ shopifyqlQuery(query: ${JSON.stringify(ql)}) { parseErrors tableData { columns { name } rows } } }`,
      }),
    });
  } catch {
    throw new ShopifyQueryError("Shopify ist nicht erreichbar.", 502);
  }
  const text = await response.text();
  let body: {
    errors?: { message?: string }[];
    data?: {
      shopifyqlQuery?: {
        parseErrors?: string[];
        tableData?: { columns?: { name?: string }[]; rows?: unknown[] };
      };
    };
  };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new ShopifyQueryError(`Shopify antwortete nicht mit JSON (HTTP ${response.status}).`, response.status >= 400 ? response.status : 502);
  }
  const graphMessage = body.errors?.map((error) => error.message).filter(Boolean).join("; ") ?? "";
  if (!response.ok || graphMessage) {
    throw new ShopifyQueryError(scrub(graphMessage || `Shopify HTTP ${response.status}`), statusFor(response.status, graphMessage));
  }
  const parsed = body.data?.shopifyqlQuery;
  const parseErrors = parsed?.parseErrors ?? [];
  if (parseErrors.length) {
    const message = parseErrors.join("; ");
    throw new ShopifyQueryError(scrub(message), statusFor(400, message));
  }
  return normalizeRows(parsed?.tableData?.columns ?? [], parsed?.tableData?.rows ?? []);
}

export function shopifyMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Shopify-Abfrage fehlgeschlagen.";
}

function pageCap(env: ShopifyEnv): number {
  const raw = (env as ShopifyEnv & { SHOPIFY_PAGE_CAP?: number }).SHOPIFY_PAGE_CAP;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : PAGE_CAP;
}

function normalizeRows(columns: { name?: string }[], rows: unknown[]): ShopifyRow[] {
  const names = columns.map((column) => column.name ?? "");
  return rows.map((row) => {
    if (row && typeof row === "object" && !Array.isArray(row)) return row as ShopifyRow;
    const out: ShopifyRow = {};
    if (Array.isArray(row)) names.forEach((name, index) => {
      if (name) out[name] = row[index];
    });
    return out;
  });
}

function statusFor(httpStatus: number, message: string): number {
  if (httpStatus === 401 || httpStatus === 403) return httpStatus;
  if (/access denied|not authorized|required scope|permission|nicht berechtigt/i.test(message)) return 403;
  if (httpStatus >= 400 && httpStatus < 500) return httpStatus;
  return 502;
}

function scrub(text: string): string {
  return text.replace(/shpat_[A-Za-z0-9]+/g, "shpat_redacted").replace(/X-Shopify-Access-Token:\s*\S+/gi, "X-Shopify-Access-Token: redacted").slice(0, 300);
}
