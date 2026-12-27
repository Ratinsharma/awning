import { getSql } from "@/lib/db";
import { diffBoard, normName, type BoardItem } from "@/lib/diff";
import { compileRulesDetailed } from "@/lib/rules";
import { createCatalogProduct, getSandboxCreds, sandboxMode } from "@/lib/paypal.server";
import { readMenuPhoto } from "@/lib/vision.server";
import { asArray, ensureShop, insertProduct, loadSnapshot } from "@/infra/db/shop-repo";
import { auditShopEvent } from "./audit";
import { allergenEditDecision, type Allergen } from "./owner-core";
import { resolveShopSlug, type Action } from "./types";

/** Owner catalog use cases: rules, product edits, board reading, go-live. */

export async function saveRules(text: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const { rules, unparsed } = compileRulesDetailed(text);
  if (unparsed.length > 0) {
    // Never silently drop owner text we did not understand.
    return {
      ok: false,
      summary: `I didn't understand: ${unparsed.map((s) => `"${s}"`).join(", ")}. Nothing was saved — rephrase those parts.`,
      snapshot: await loadSnapshot(shop),
    };
  }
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
  // Erased from the board = no longer sellable: deactivate removed items
  // (diffBoard now surfaces them) instead of leaving them orderable.
  for (const line of lines) {
    if (line.kind !== "removed") continue;
    const gone = snapshot.products.find((p) => normName(p.name) === normName(line.name));
    if (gone) await sql`update products set available = false, stock = 0 where id = ${gone.id}`;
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

/* --------------------- allergen edits (Phase 5 Team C) -------------------- */

export type UpdateProductAllergensInput = {
  /** Product id (products.id), as in updateProduct. */
  id: string;
  /** Full explicit allergen list; [] means "none of the EU 14". */
  allergens: string[];
  /** Must be true: allergens are owner-confirmed, never guessed or cleared by accident. */
  confirmed: boolean;
  /** Optimistic guard: refuse if the current version is not this. */
  expectedVersion?: number;
  shopSlug?: string;
};

export type AllergenHistoryEntry = {
  version: number;
  productId: string;
  sku: string;
  before: string[];
  after: string[];
  at: string;
};

async function allergenHistory(
  sql: Awaited<ReturnType<typeof getSql>>,
  shop: string,
  productId: string,
) {
  const rows = await sql<{ detail: string; created_at: string }>`
    select detail,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at
    from agent_events
    where shop_id = ${shop} and kind = 'allergens_edited'
    order by id asc`;
  // Filtered in JS below: detail is text, and a malformed audit row must
  // be skippable rather than failing a jsonb cast for the whole history.
  const entries: AllergenHistoryEntry[] = [];
  for (const row of rows) {
    try {
      const detail = JSON.parse(row.detail) as Partial<AllergenHistoryEntry>;
      if (detail.productId !== productId) continue;
      entries.push({
        version: Number(detail.version ?? entries.length + 1),
        productId,
        sku: String(detail.sku ?? ""),
        before: Array.isArray(detail.before) ? detail.before.map(String) : [],
        after: Array.isArray(detail.after) ? detail.after.map(String) : [],
        at: row.created_at,
      });
    } catch {
      // A malformed audit row is skipped, never treated as an edit.
    }
  }
  return entries;
}

/** Current allergen version for a product (0 = never edited via this path). */
export async function productAllergenVersion(
  productId: string,
  shopSlug?: string,
): Promise<number> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  return (await allergenHistory(sql, shop, productId)).length;
}

/** Versioned allergen edit history for a product, oldest first. */
export async function getProductAllergenHistory(
  productId: string,
  shopSlug?: string,
): Promise<AllergenHistoryEntry[]> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  return allergenHistory(sql, shop, productId);
}

/**
 * Edit allergens on an existing item. Owner-confirmed and versioned:
 * every change appends an 'allergens_edited' audit event with before/after
 * and a monotonically increasing version (count of prior edits + 1), so
 * "what did the board say when this order was placed?" stays answerable.
 * Board-photo commits (commitReading) can still overwrite allergens; that
 * path is not versioned here — coordinator note in the Phase 5 report.
 *
 * Wiring (coordinator): owner-gated server fn saveProductAllergens calling
 * this; board.tsx allergen row gets EU-14 checkboxes + confirm, sending
 * expectedVersion from ProductRow.allergenVersion once shop-repo selects it.
 */
export async function updateProductAllergens(input: UpdateProductAllergensInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const sql = await getSql();
  const rows = await sql<{ id: string; sku: string; name: string; allergens: unknown }>`
    select id, sku, name, allergens from products
    where id = ${input.id} and shop_id = ${shop}`;
  const product = rows[0];
  if (!product) {
    return { ok: false, summary: "No such item.", snapshot: await loadSnapshot(shop) };
  }
  const current = asArray(product.allergens);
  const decision = allergenEditDecision({
    allergens: input.allergens,
    confirmed: input.confirmed,
    current,
  });
  if (!decision.ok) {
    return {
      ok: false,
      summary: decision.summary,
      code: decision.code,
      snapshot: await loadSnapshot(shop),
    };
  }
  const history = await allergenHistory(sql, shop, input.id);
  const version = history.length;
  if (input.expectedVersion != null && input.expectedVersion !== version) {
    return {
      ok: false,
      summary: `Allergens for ${product.name} changed since you opened this (now version ${version}). Refresh and check again.`,
      code: "allergen_version_conflict",
      allergenVersion: version,
      snapshot: await loadSnapshot(shop),
    };
  }
  if (!decision.changed) {
    return {
      ok: true,
      summary: `Allergens for ${product.name} already say that. Nothing changed.`,
      allergenVersion: version,
      snapshot: await loadSnapshot(shop),
    };
  }
  const next: Allergen[] = decision.allergens;
  // CAS on the exact current allergen set: a racing edit/board commit wins
  // and this edit refuses instead of silently overwriting it.
  const claimed = await sql<{ id: string }>`
    update products set allergens = ${JSON.stringify(next)}::jsonb
    where id = ${input.id} and shop_id = ${shop}
      and allergens = ${JSON.stringify(current)}::jsonb
    returning id`;
  if (claimed.length === 0) {
    return {
      ok: false,
      summary: `Allergens for ${product.name} changed while you were editing. Refresh and check again.`,
      code: "allergen_version_conflict",
      snapshot: await loadSnapshot(shop),
    };
  }
  await auditShopEvent(sql, shop, "allergens_edited", {
    productId: input.id,
    sku: product.sku,
    version: version + 1,
    before: current,
    after: next,
  });
  return {
    ok: true,
    summary: next.length
      ? `${product.name} now lists: ${next.join(", ")}.`
      : `${product.name} now lists none of the EU 14 allergens.`,
    allergenVersion: version + 1,
    snapshot: await loadSnapshot(shop),
  };
}
