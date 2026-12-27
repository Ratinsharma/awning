import { getSql, type Sql } from "@/lib/db";
import { OPENING_BOARD } from "@/lib/boards";
import { normName, type BoardItem } from "@/lib/diff";
import { aggregateStockLines } from "@/lib/money-core";
import { compileRules, isRule, type Rule } from "@/lib/rules";
import { sandboxMode } from "@/lib/paypal.server";
import {
  DEFAULT_SHOP_SLUG,
  resolveShopSlug,
  type AgentStat,
  type OrderRow,
  type ShopSnapshot,
} from "@/app/types";

/** DB repositories + snapshot read model (extracted from shop.server.ts). */

export const SEED: { id: string; sku: string; item: BoardItem }[] = [
  ["p-tea", "TEA"],
  ["p-scone", "SCONE"],
  ["p-soup", "SOUP"],
  ["p-cake", "CAKE-VAN"],
  ["p-croissant", "CROISS-ALM"],
].map(([id, sku], index) => ({ id, sku, item: OPENING_BOARD[index] }));

export function asArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return [];
    }
  }
  return [];
}

export function asRules(value: unknown): Rule[] {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(raw) ? raw.filter(isRule) : [];
}

export function asLines(value: unknown): OrderRow["lines"] {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((line) => line && typeof line === "object")
    .map((line) => {
      const row = line as OrderRow["lines"][number];
      return {
        sku: String(row.sku),
        name: String(row.name),
        qty: Number(row.qty),
        unitCents: Number(row.unitCents),
      };
    });
}

export async function ensureShop(sql: Sql, shop: string) {
  const rules = JSON.stringify(
    compileRules("24 hours' notice for cakes, max 10 per order, no discounts, 8 orders a minute."),
  );
  await sql`insert into shops (id, slug, name, rules_json, live)
    values (${shop}, ${shop}, ${shop === DEFAULT_SHOP_SLUG ? "Linden" : shop}, ${rules}::jsonb, false)
    on conflict (id) do nothing`;
  const existing = await sql<{
    n: number;
  }>`select count(*)::int as n from products where shop_id = ${shop}`;
  if ((existing[0]?.n ?? 0) > 0 || shop !== DEFAULT_SHOP_SLUG) return; // seed board is demo-only
  for (const row of SEED) {
    await insertProduct(sql, shop, row.id, row.sku, row.item, null);
  }
}

export async function insertProduct(
  sql: Sql,
  shop: string,
  id: string,
  sku: string,
  item: BoardItem,
  paypalProductId: string | null,
) {
  await sql`insert into products
    (id, shop_id, sku, name, detail, price_cents, currency, allergens, lead_hours, stock, available, paypal_product_id)
    values (
      ${id}, ${shop}, ${sku}, ${item.name}, ${item.detail ?? ""}, ${item.priceCents}, ${"EUR"},
      ${JSON.stringify(item.allergens)}::jsonb, ${item.leadHours}, ${item.available ? 20 : 0},
      ${item.available}, ${paypalProductId}
    )
    on conflict (id) do nothing`;
}

export async function loadSnapshot(shopSlug?: string): Promise<ShopSnapshot> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  await ensureShop(sql, shop);
  const shops = await sql<{
    id: string;
    slug: string;
    name: string;
    rules_json: unknown;
    live: boolean;
  }>`
    select id, slug, name, rules_json, live from shops where id = ${shop}`;
  const shopRow = shops[0];
  if (!shopRow) throw new Error(`Shop ${shop} is missing from the shop table.`);
  const products = await sql<Record<string, unknown>>`
    select id, sku, name, detail, price_cents, currency, allergens, lead_hours, stock, available, paypal_product_id
    from products where shop_id = ${shop} order by name`;
  const orders = await sql<Record<string, unknown>>`
    select id, status, total_cents, currency, lines_json, notes, cart_signature, paypal_order_id,
      paypal_capture_id, paypal_refund_id, idempotency_key, attention_reason,
      tracking_number, tracker_id, mode, blocked_rule, agent_name,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at
    from orders where shop_id = ${shop} order by created_at desc limit 40`;
  const gaps = await sql<{ id: string; query: string; asks: number; status: string }>`
    select id, query, asks, status from demand_gaps where shop_id = ${shop} order by asks desc, query`;
  const events = await sql<{ agent_name: string; kind: string }>`
    select agent_name, kind from agent_events where shop_id = ${shop} order by created_at desc limit 200`;

  const agents = new Map<string, AgentStat>();
  for (const event of events) {
    const row = agents.get(event.agent_name) ?? {
      agentName: event.agent_name,
      asks: 0,
      blocked: 0,
      captured: 0,
    };
    if (event.kind === "asked") row.asks += 1;
    if (event.kind === "blocked") row.blocked += 1;
    if (event.kind === "captured") row.captured += 1;
    agents.set(event.agent_name, row);
  }

  const mappedOrders: OrderRow[] = orders.map((row) => ({
    id: String(row.id),
    status: String(row.status),
    totalCents: Number(row.total_cents),
    currency: String(row.currency),
    lines: asLines(row.lines_json),
    notes: String(row.notes ?? ""),
    cartSignature: row.cart_signature ? String(row.cart_signature) : null,
    paypalOrderId: row.paypal_order_id ? String(row.paypal_order_id) : null,
    paypalCaptureId: row.paypal_capture_id ? String(row.paypal_capture_id) : null,
    paypalRefundId: row.paypal_refund_id ? String(row.paypal_refund_id) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    attentionReason: row.attention_reason ? String(row.attention_reason) : null,
    trackingNumber: row.tracking_number ? String(row.tracking_number) : null,
    trackerId: row.tracker_id ? String(row.tracker_id) : null,
    mode: row.mode === "live" ? "live" : "replay",
    blockedRule: row.blocked_rule ? String(row.blocked_rule) : null,
    agentName: String(row.agent_name),
    createdAt: String(row.created_at),
  }));

  return {
    shop: {
      id: shopRow.id,
      slug: shopRow.slug,
      name: shopRow.name,
      rules: asRules(shopRow.rules_json),
      live: Boolean(shopRow.live),
    },
    mode: sandboxMode(),
    products: products.map((row) => ({
      id: String(row.id),
      sku: String(row.sku),
      name: String(row.name),
      detail: String(row.detail ?? ""),
      priceCents: Number(row.price_cents),
      currency: "EUR",
      allergens: asArray(row.allergens),
      leadHours: Number(row.lead_hours),
      stock: Number(row.stock),
      available: Boolean(row.available),
      paypalProductId: row.paypal_product_id ? String(row.paypal_product_id) : null,
    })),
    orders: mappedOrders,
    gaps: gaps.map((gap) => ({ ...gap, asks: Number(gap.asks) })),
    agents: [...agents.values()],
    blocked: mappedOrders
      .filter((order) => order.status === "blocked")
      .slice(0, 12)
      .map((order) => ({
        id: order.id,
        reason: order.blockedRule ?? "blocked",
        notes: order.notes,
        createdAt: order.createdAt,
      })),
  };
}

export async function recentCount(sql: Sql, shop: string): Promise<number> {
  const rows = await sql<{ n: number }>`
    select count(*)::int as n from orders
    where shop_id = ${shop} and status <> 'blocked' and created_at > now() - interval '1 minute'`;
  return rows[0]?.n ?? 0;
}

export async function logGap(sql: Sql, shop: string, query: string) {
  const key = normName(query);
  if (!key) return;
  const id = `gap-${key.replace(/ /g, "-").slice(0, 40)}`;
  await sql`insert into demand_gaps (id, shop_id, query, asks)
    values (${id}, ${shop}, ${key}, 1)
    on conflict (shop_id, query) do update
    set asks = demand_gaps.asks + 1, updated_at = now()`;
}

export async function logEvent(
  sql: Sql,
  shop: string,
  agent: string,
  kind: string,
  detail: string,
) {
  await sql`insert into agent_events (id, shop_id, agent_name, kind, detail)
    values (${crypto.randomUUID()}, ${shop}, ${agent}, ${kind}, ${detail})`;
}

/* ------------------------- Phase 0 money helpers ------------------------- */

/** Stable per-order key for PayPal-Request-Id derivation (legacy fallback: order id). */

export async function decrementStock(
  sql: Sql,
  shop: string,
  lines: { sku: string; qty: number }[],
): Promise<string[]> {
  const short: string[] = [];
  for (const line of aggregateStockLines(lines)) {
    const updated = await sql<{ id: string }>`
      update products set stock = stock - ${line.qty}
      where shop_id = ${shop} and sku = ${line.sku} and stock >= ${line.qty}
      returning id`;
    if (updated.length === 0) short.push(line.sku);
  }
  return short;
}

export async function findByIdempotencyKey(
  sql: Sql,
  shop: string,
  key: string,
): Promise<Record<string, unknown> | null> {
  const rows = await sql<Record<string, unknown>>`
    select * from orders where shop_id = ${shop} and idempotency_key = ${key} limit 1`;
  return rows[0] ?? null;
}

/**
 * If this idempotency key already produced an order, the Action that
 * returns it (or rejects a same-key/different-request conflict).
 * Null means the key is new and placement may proceed.
 */
