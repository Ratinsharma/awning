import { getSql } from "@/lib/db";
import { loadSnapshot } from "@/infra/db/shop-repo";
import { auditOrderEvent } from "./audit";
import { attentionRoute, cleanReason, resolveDecision } from "./owner-core";
import { approveOwner } from "./owner";
import { captureShop } from "./orders-money";
import { resolveShopSlug, type Action, type AttentionItem } from "./types";
import { log } from "./log";

/**
 * needs_attention retry surface (Phase 5 Team C): list / retry / resolve.
 * Routing and guards are pure (owner-core attentionRoute/resolveDecision);
 * retries delegate to the existing deliberate exits — captureShop
 * re-verifies against PayPal before capturing, approveOwner executes
 * refund/release retries with stable PayPal-Request-Ids — so a retry here
 * cannot double-charge or double-refund. Manual resolve is whitelisted by
 * reason, owner-confirmed, note-required, CAS-guarded and audited; money
 * evidence conflicts (amount/currency/mode mismatches) have no manual
 * exit here at all.
 *
 * Wiring (coordinator): owner-gated server fns listAttention /
 * retryAttention / resolveAttention calling these; today.tsx needs-OK
 * section renders Action.attention with Retry (retryable) and Resolve
 * (resolvable, note + confirm) instead of routing every needs_attention
 * card to approveOwnerStep.
 */

export type ResolveNeedsAttentionInput = {
  orderId: string;
  /** Whitelisted per reason; see attentionRoute().resolveTo. */
  toStatus: "captured" | "tracked" | "blocked";
  /** How it was sorted, for the audit record. Required. */
  note: string;
  confirmed: boolean;
  shopSlug?: string;
};

export async function listNeedsAttention(shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const rows = await sql<Record<string, unknown>>`
    select id, status, attention_reason, total_cents, currency, mode, agent_name,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at
    from orders
    where shop_id = ${shop} and status = 'needs_attention'
    order by created_at asc limit 100`;
  const attention: AttentionItem[] = rows.map((row) => {
    const reason = row.attention_reason ? String(row.attention_reason) : "";
    return {
      orderId: String(row.id),
      status: String(row.status),
      reason,
      totalCents: Number(row.total_cents),
      currency: String(row.currency),
      mode: row.mode === "live" ? "live" : "replay",
      agentName: String(row.agent_name),
      createdAt: String(row.created_at),
      route: attentionRoute(reason),
    };
  });
  return {
    ok: true,
    summary: attention.length
      ? `${attention.length} order${attention.length === 1 ? "" : "s"} need${attention.length === 1 ? "s" : ""} attention.`
      : "Nothing needs attention.",
    snapshot: await loadSnapshot(shop),
    attention,
  };
}

export async function retryNeedsAttention(orderId: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  log("info", "order.attention_retry.start", { shop, orderId });
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) {
    return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  }
  if (order.status !== "needs_attention") {
    return {
      ok: false,
      summary: "That order is not in needs_attention, so there is nothing to retry.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  const reason = String(order.attention_reason ?? "");
  const route = attentionRoute(reason);
  if (!route.retryable || !route.retryAction) {
    return {
      ok: false,
      summary: `This order cannot be retried automatically (${reason || "unknown"}). ${route.guidance}`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  await auditOrderEvent(sql, {
    shop,
    orderId,
    kind: "attention_retry",
    fromState: "needs_attention",
    toState: "needs_attention",
    reason: `${reason} via ${route.retryAction}`,
  });
  // Deliberate exits only: capture re-verification, or owner approval for
  // refund/release. Both reuse stable PayPal-Request-Ids.
  return route.retryAction === "capture" ? captureShop(orderId, shop) : approveOwner(orderId, shop);
}

export async function resolveNeedsAttention(input: ResolveNeedsAttentionInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  log("info", "order.attention_resolve.start", { shop, orderId: input.orderId });
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${input.orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) {
    return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  }
  if (order.status !== "needs_attention") {
    return {
      ok: false,
      summary: "That order is not in needs_attention, so there is nothing to resolve.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  const reason = String(order.attention_reason ?? "");
  const decision = resolveDecision({
    reason,
    toStatus: input.toStatus,
    confirmed: input.confirmed,
    note: input.note,
    hasTracker: Boolean(order.tracker_id),
  });
  if (!decision.ok) {
    return {
      ok: false,
      summary: decision.summary,
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  const note = cleanReason(input.note);
  const claimed = await sql<{ id: string }>`
    update orders set
      status = ${decision.toStatus},
      blocked_rule = ${decision.toStatus === "blocked" ? reason : (order.blocked_rule ?? null)},
      attention_reason = null
    where id = ${input.orderId} and shop_id = ${shop}
      and status = 'needs_attention' and attention_reason = ${reason}
    returning id`;
  if (claimed.length === 0) {
    return {
      ok: false,
      summary: "That order changed while you were resolving it. Refresh and check again.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  await auditOrderEvent(sql, {
    shop,
    orderId: input.orderId,
    kind: "attention_resolved",
    fromState: "needs_attention",
    toState: decision.toStatus,
    reason: `${reason}: ${note}`,
  });
  return {
    ok: true,
    summary:
      decision.toStatus === "blocked"
        ? "Order closed as blocked. No money was taken."
        : "Order resolved back to the pickup queue.",
    snapshot: await loadSnapshot(shop),
    orderId: input.orderId,
  };
}
