import { getSql } from "@/lib/db";
import { diffBoard, normName, type BoardItem } from "@/lib/diff";
import { compileRules } from "@/lib/rules";
import { createCatalogProduct, getSandboxCreds, sandboxMode } from "@/lib/paypal.server";
import { readMenuPhoto } from "@/lib/vision.server";
import { ensureShop, insertProduct, loadSnapshot } from "@/infra/db/shop-repo";
import { resolveShopSlug, type Action } from "./types";

/** Owner catalog use cases: rules, product edits, board reading, go-live. */

export async function saveRules(text: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const rules = compileRules(text);
  if (rules.length === 0) {
    return {
      ok: false,
      summary:
        "Couldn't turn that into a rule. Try: 24 hours' notice for cakes, max 10 per order, no discounts.",
      snapshot: await loadSnapshot(shop),
    };
  }
  const sql = await getSql();
  await sql`update shops set rules_json = ${JSON.stringify(rules)}::jsonb where id = ${shop}`;
  return {
    ok: true,
    summary: "Rules saved. Code enforces them from here.",
    snapshot: await loadSnapshot(shop),
  };
}

export async function updateProduct(input: {
  id: string;
  name?: string;
  priceCents?: number;
  leadHours?: number;
  stock?: number;
  available?: boolean;
  shopSlug?: string;
}): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const name = input.name?.trim();
  if (name != null && (name.length < 1 || name.length > 80)) {
    return { ok: false, summary: "Name looks wrong.", snapshot: await loadSnapshot(shop) };
  }
  if (input.priceCents != null && (input.priceCents < 0 || input.priceCents > 1_000_000)) {
    return { ok: false, summary: "Price is out of range.", snapshot: await loadSnapshot(shop) };
  }
  if (input.stock != null && (!Number.isSafeInteger(input.stock) || input.stock < 0)) {
    return { ok: false, summary: "Stock cannot be negative.", snapshot: await loadSnapshot(shop) };
  }
  const sql = await getSql();
  const current = await sql<{
    name: string;
    price_cents: number;
    lead_hours: number;
    stock: number;
    available: boolean;
  }>`
    select name, price_cents, lead_hours, stock, available from products where id = ${input.id} and shop_id = ${shop}`;
  const row = current[0];
  if (!row) return { ok: false, summary: "No such item.", snapshot: await loadSnapshot(shop) };
  await sql`update products set
    name = ${name ?? row.name},
    price_cents = ${input.priceCents ?? Number(row.price_cents)},
    lead_hours = ${input.leadHours ?? Number(row.lead_hours)},
    stock = ${input.stock ?? Number(row.stock)},
    available = ${input.available ?? Boolean(row.available)}
    where id = ${input.id} and shop_id = ${shop}`;
  return { ok: true, summary: "Catalog updated.", snapshot: await loadSnapshot(shop) };
}

export function skuFor(name: string, taken: Set<string>): string {
  const base =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 18) || "ITEM";
  let sku = base;
  let n = 2;
  while (taken.has(sku)) sku = `${base.slice(0, 14)}-${n++}`;
  return sku;
}

export async function commitReading(items: BoardItem[], shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  await ensureShop(sql, shop);
  const snapshot = await loadSnapshot(shop);
  const lines = diffBoard(snapshot.products, items);
  const taken = new Set(snapshot.products.map((product) => product.sku));
  for (const item of items) {
    const current = snapshot.products.find(
      (product) => normName(product.name) === normName(item.name),
    );
    if (!current) {
      const sku = skuFor(item.name, taken);
      taken.add(sku);
      await insertProduct(sql, shop, crypto.randomUUID(), sku, item, null);
      continue;
    }
    await sql`update products set
      price_cents = ${item.priceCents},
      available = ${item.available},
      stock = ${item.available ? Math.max(current.stock, 1) : 0},
      lead_hours = ${item.leadHours},
      allergens = ${JSON.stringify(item.allergens.length ? item.allergens : current.allergens)}::jsonb,
      detail = ${item.detail || current.detail}
      where id = ${current.id}`;
  }
  const summary = lines.length
    ? `Board updated. ${lines.length} change${lines.length === 1 ? "" : "s"}.`
    : "The board matches the catalog.";
  return { ok: true, summary, lines, snapshot: await loadSnapshot(shop) };
}

export async function previewReading(items: BoardItem[], shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const snapshot = await loadSnapshot(shop);
  const lines = diffBoard(snapshot.products, items);
  return {
    ok: true,
    summary: lines.length
      ? `${lines.length} change${lines.length === 1 ? "" : "s"} on the board.`
      : "No changes.",
    lines,
    snapshot,
  };
}

export async function readUploadedBoard(dataUrl: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  try {
    const items = await readMenuPhoto(dataUrl);
    const preview = await previewReading(items, shop);
    return { ...preview, items };
  } catch (error) {
    return {
      ok: false,
      summary: error instanceof Error ? error.message : "Could not read that photo.",
      snapshot: await loadSnapshot(shop),
    };
  }
}

export async function goLive(shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const snapshot = await loadSnapshot(shop);
  const creds = getSandboxCreds();
  const failures: string[] = [];
  for (const product of snapshot.products) {
    if (!product.available) continue;
    if (creds) {
      if (product.paypalProductId && !product.paypalProductId.startsWith("REPLAY-")) continue;
      const created = await createCatalogProduct(creds, product);
      if (!created.ok || !created.body.id) {
        failures.push(`${product.name}: ${created.ok ? "no id" : created.summary}`);
        continue;
      }
      await sql`update products set paypal_product_id = ${created.body.id} where id = ${product.id}`;
    } else if (!product.paypalProductId) {
      await sql`update products set paypal_product_id = ${`REPLAY-${product.sku}`} where id = ${product.id}`;
    }
  }
  await sql`update shops set live = true where id = ${shop}`;
  if (failures.length) {
    return { ok: false, summary: failures.join(" "), snapshot: await loadSnapshot(shop) };
  }
  const mode = sandboxMode();
  return {
    ok: true,
    summary:
      mode === "live"
        ? "Live. Each item has a PayPal product id. Prices stay in Awning."
        : "Replay. Product ids are local. Connect sandbox keys to call create_product.",
    snapshot: await loadSnapshot(shop),
  };
}
