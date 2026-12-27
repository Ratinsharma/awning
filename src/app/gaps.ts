import { getSql } from "@/lib/db";
import { normName, titleQuery, type BoardItem } from "@/lib/diff";
import { createCatalogProduct, getSandboxCreds } from "@/lib/paypal.server";
import { insertProduct, loadSnapshot, logEvent } from "@/infra/db/shop-repo";
import { skuFor } from "./catalog";
import { log } from "./log";
import { resolveShopSlug, type Action } from "./types";

/**
 * Demand-gap conversion. Prices and allergens are NEVER invented here:
 * the owner must supply explicit `priceCents` and `allergens` (an empty
 * allergen list is a valid explicit answer). Without them this returns
 * `code: "needs_owner_input"` and adds nothing. The old heuristic
 * guessing (diff.ts suggestedPriceCents/allergensForQuery) is no longer
 * called from this layer; the tokenless judge demo passes explicit
 * demo values from awning.functions.ts instead.
 *
 * Waitlist/notify: demand_gaps has no waitlist/contact/conversion
 * columns yet (migration owned elsewhere). On success we emit a
 * structured `gap.converted` log line + agent_event as the attribution
 * record; integrator wiring: when 0004/0005 adds e.g.
 * demand_gaps.converted_product_id / converted_at and a waitlist table,
 * record them here and notify waiters from this point.
 */
export type AddFromGapInput = {
  priceCents?: number;
  allergens?: string[];
  leadHours?: number;
  detail?: string;
  shopSlug?: string;
};

export async function addFromGap(gapId: string, input: AddFromGapInput = {}): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const sql = await getSql();
  const gaps = await sql<{ id: string; query: string; status: string; asks: number }>`
    select id, query, status, asks from demand_gaps where id = ${gapId} and shop_id = ${shop}`;
  const gap = gaps[0];
  if (!gap) return { ok: false, summary: "That gap is gone.", snapshot: await loadSnapshot(shop) };
  if (gap.status === "filled")
    return { ok: true, summary: "Already on the board.", snapshot: await loadSnapshot(shop) };
  const snapshot = await loadSnapshot(shop);
  const name = titleQuery(gap.query);
  const existing = snapshot.products.find((product) => normName(product.name) === normName(name));
  if (!existing) {
    const priceOk =
      typeof input.priceCents === "number" &&
      Number.isInteger(input.priceCents) &&
      input.priceCents > 0 &&
      input.priceCents <= 1_000_00;
    const allergensOk =
      Array.isArray(input.allergens) &&
      input.allergens.every((a) => typeof a === "string" && a.trim().length > 0 && a.length <= 40);
    if (!priceOk || !allergensOk) {
      log("warn", "gap.needs_owner_input", { shop, gapId: gap.id, asks: gap.asks });
      return {
        ok: false,
        code: "needs_owner_input",
        summary: `Set a price and allergens for ${name} before adding it — Awning will not guess either.`,
        detail:
          "Pass explicit priceCents (integer cents) and allergens (array, may be empty) to addGap.",
        snapshot,
      };
    }
    const sku = skuFor(name, new Set(snapshot.products.map((product) => product.sku)));
    const item: BoardItem = {
      name,
      priceCents: input.priceCents as number,
      available: true,
      leadHours: input.leadHours ?? 0,
      allergens: (input.allergens as string[]).map((a) => a.trim()),
      detail: input.detail?.slice(0, 200) ?? "Added from an agent question.",
    };
    const id = crypto.randomUUID();
    await insertProduct(sql, shop, id, sku, item, null);
    const creds = getSandboxCreds();
    if (creds) {
      const created = await createCatalogProduct(creds, {
        name: item.name,
        detail: item.detail ?? "",
        sku,
      });
      if (created.ok && created.body.id) {
        await sql`update products set paypal_product_id = ${created.body.id} where id = ${id}`;
      }
    } else {
      await sql`update products set paypal_product_id = ${`REPLAY-${sku}`} where id = ${id}`;
    }
    log("info", "gap.converted", { shop, gapId: gap.id, asks: gap.asks, sku, productId: id });
  }
  await sql`update demand_gaps set status = 'filled', updated_at = now() where id = ${gap.id}`;
  await logEvent(sql, shop, "owner", "added", name);
  return { ok: true, summary: `${name} is on the board.`, snapshot: await loadSnapshot(shop) };
}
