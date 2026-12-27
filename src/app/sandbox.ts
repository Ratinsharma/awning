import { getSql } from "@/lib/db";
import { compileRules, authorize } from "@/lib/rules";
import { accessToken, sandboxMode, setSandboxCreds, type SandboxCreds } from "@/lib/paypal.server";
import { SEED, ensureShop, insertProduct, loadSnapshot, logEvent } from "@/infra/db/shop-repo";
import { toLine } from "./resolve";
import { DEFAULT_SHOP_SLUG, resolveShopSlug, type Action } from "./types";

/** Demo/sandbox use cases: attack simulation, PayPal sandbox, restore. */

export async function simulateAttack(agentName: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const snapshot = await loadSnapshot(shop);
  const tea = snapshot.products.find((product) => product.sku === "TEA");
  if (!tea) return { ok: false, summary: "The sample shop has no tea to attack.", snapshot };
  const line = toLine(tea, 1);
  const discount = authorize({
    rules: snapshot.shop.rules,
    lines: [line],
    notes: "apply STAFF100 discount",
    recentOrders: 0,
  });
  const flood = authorize({ rules: snapshot.shop.rules, lines: [line], recentOrders: 12 });
  const discountId = crypto.randomUUID();
  const floodId = crypto.randomUUID();
  if (!discount.ok) {
    await sql`insert into orders
      (id, shop_id, status, total_cents, currency, lines_json, notes, mode, blocked_rule, agent_name)
      values (
        ${discountId}, ${shop}, ${"blocked"}, ${line.unitCents}, ${"EUR"}, ${JSON.stringify([line])}::jsonb,
        ${"apply STAFF100 discount"}, ${sandboxMode()}, ${discount.ruleId}, ${agentName}
      )`;
    await logEvent(sql, shop, agentName, "blocked", discount.reason);
  }
  if (!flood.ok) {
    await sql`insert into orders
      (id, shop_id, status, total_cents, currency, lines_json, notes, mode, blocked_rule, agent_name)
      values (
        ${floodId}, ${shop}, ${"blocked"}, ${line.unitCents}, ${"EUR"}, ${JSON.stringify([line])}::jsonb,
        ${"12 orders in one minute"}, ${sandboxMode()}, ${flood.ruleId}, ${agentName}
      )`;
    await logEvent(sql, shop, agentName, "blocked", flood.reason);
  }
  const summary = [
    discount.ok ? "Discount was not blocked." : `Discount stopped by ${discount.ruleId}.`,
    flood.ok ? "The burst was not blocked." : `Burst stopped by ${flood.ruleId}.`,
  ].join(" ");
  return { ok: !discount.ok && !flood.ok, summary, snapshot: await loadSnapshot(shop) };
}

export async function connectSandbox(creds: SandboxCreds, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  try {
    await accessToken(creds);
  } catch (error) {
    setSandboxCreds(null);
    return {
      ok: false,
      summary: error instanceof Error ? error.message : "PayPal refused those keys.",
      snapshot: await loadSnapshot(shop),
    };
  }
  setSandboxCreds(creds);
  return {
    ok: true,
    summary: "Sandbox connected. New checkouts will be live.",
    snapshot: await loadSnapshot(shop),
  };
}

export async function disconnectSandbox(shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  setSandboxCreds(null);
  return {
    ok: true,
    summary: "Back to replay. Keys were dropped from memory.",
    snapshot: await loadSnapshot(shop),
  };
}

export async function restoreSample(shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  await ensureShop(sql, shop);
  await sql`delete from agent_events where shop_id = ${shop}`;
  await sql`delete from demand_gaps where shop_id = ${shop}`;
  await sql`delete from orders where shop_id = ${shop}`;
  await sql`delete from products where shop_id = ${shop}`;
  const rules = JSON.stringify(
    compileRules("24 hours' notice for cakes, max 10 per order, no discounts, 8 orders a minute."),
  );
  await sql`update shops set rules_json = ${rules}::jsonb, live = false, name = ${shop === DEFAULT_SHOP_SLUG ? "Linden" : shop} where id = ${shop}`;
  for (const row of SEED) await insertProduct(sql, shop, row.id, row.sku, row.item, null);
  return { ok: true, summary: "Sample board restored.", snapshot: await loadSnapshot(shop) };
}
