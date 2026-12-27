import { getSql } from "@/lib/db";
import { loadSnapshot } from "@/infra/db/shop-repo";
import { auditId, auditOrderEvent } from "./audit";
import {
  cleanReason,
  encodeRefundProposal,
  parseRefundProposal,
  partialRefundDecision,
  type RefundState,
} from "./owner-core";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/**
 * (Partial) refund proposals (Phase 5 Team C). Execution stays in owner.ts
 * executeRefund behind the approval card — proposing never moves money.
 *
 * Amount validation is against captured − already refunded
 * (orders.refunded_cents, migration 0004): a partial refund can never take
 * the total refunded past the captured total. The proposed amount rides in
 * attention_reason (refund_proposed:<cents>:<proposalId>) with the durable
 * record in order_events, because orders has no proposed-amount column.
 * Legacy refundShop (orders-money.ts) proposes by status alone; with no
 * encoded amount, executeRefund refunds everything remaining, as before.
 *
 * Wiring (coordinator): owner-gated server fn proposeRefund
 * ({orderId, amountCents?}) calling proposePartialRefund; today.tsx refund
 * button gains an amount field (default = remaining). approveOwnerStep /
 * decline wiring then execute/withdraw exactly this proposal.
 */

export type ProposePartialRefundInput = {
  orderId: string;
  /** Integer cents; omit to propose refunding everything remaining. */
  amountCents?: number;
  reason?: string;
  shopSlug?: string;
};

export function refundStateFromRow(
  order: Record<string, unknown>,
  proposedAmountCents: number | null = null,
): RefundState {
  const capturedCents = Number(order.total_cents);
  const refundedCents = Number(order.refunded_cents ?? 0);
  return {
    orderId: String(order.id),
    status: String(order.status),
    capturedCents,
    refundedCents,
    remainingCents: Math.max(0, capturedCents - refundedCents),
    proposedAmountCents,
    currency: String(order.currency),
  };
}

/** Refund progress for one order, or null when there is no such order. */
export async function getRefundState(
  orderId: string,
  shopSlug?: string,
): Promise<RefundState | null> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) return null;
  const proposal = parseRefundProposal(
    order.attention_reason ? String(order.attention_reason) : null,
  );
  return refundStateFromRow(order, proposal?.amountCents ?? null);
}

export async function proposePartialRefund(input: ProposePartialRefundInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const reason = cleanReason(input.reason);
  log("info", "order.refund_propose.start", { shop, orderId: input.orderId });
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${input.orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) {
    return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  }
  const status = String(order.status);
  const existing = parseRefundProposal(
    order.attention_reason ? String(order.attention_reason) : null,
  );
  if (status === "refund_proposed" || status === "refund_pending") {
    const state = refundStateFromRow(order, existing?.amountCents ?? null);
    if (
      status === "refund_proposed" &&
      input.amountCents != null &&
      input.amountCents !== (existing?.amountCents ?? state.remainingCents)
    ) {
      return {
        ok: false,
        summary: `A refund of ${existing?.amountCents ?? state.remainingCents} cents is already waiting for the owner. Decline that proposal first to change the amount.`,
        snapshot: await loadSnapshot(shop),
        orderId: input.orderId,
        refund: state,
      };
    }
    return {
      ok: true,
      summary:
        status === "refund_pending"
          ? "Refund is PENDING at PayPal, not yet refunded. The owner can re-check it from the approval card."
          : "Refund is waiting on the owner card.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
      refund: state,
    };
  }
  if (status !== "captured" && status !== "tracked") {
    return {
      ok: false,
      summary: "Only a captured order can be refunded.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
      refund: refundStateFromRow(order),
    };
  }
  const decision = partialRefundDecision({
    capturedCents: Number(order.total_cents),
    refundedCents: Number(order.refunded_cents ?? 0),
    amountCents: input.amountCents,
  });
  if (!decision.ok) {
    return {
      ok: false,
      summary: decision.summary,
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
      refund: refundStateFromRow(order),
    };
  }
  const proposalId = auditId("rp");
  const claimed = await sql<{ id: string }>`
    update orders set status = 'refund_proposed',
      attention_reason = ${encodeRefundProposal(decision.amountCents, proposalId)}
    where id = ${input.orderId} and shop_id = ${shop} and status = ${status}
      and refunded_cents = ${Number(order.refunded_cents ?? 0)}
    returning id`;
  if (claimed.length === 0) {
    return {
      ok: false,
      summary: "That order changed while the refund was being proposed. Refresh and check again.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  await auditOrderEvent(sql, {
    shop,
    orderId: input.orderId,
    kind: "refund_proposed",
    fromState: status,
    toState: "refund_proposed",
    reason: JSON.stringify({
      amountCents: decision.amountCents,
      proposalId,
      remainingAfterCents: decision.remainingAfterCents,
      fullyRefunded: decision.fullyRefunded,
      note: reason || null,
    }),
    idempotencyKey: proposalId,
  });
  return {
    ok: true,
    summary: decision.fullyRefunded
      ? "Refund proposed for the full remaining amount. The owner approves it before PayPal is called."
      : `Partial refund of ${decision.amountCents} cents proposed (${decision.remainingAfterCents} cents would remain refundable). The owner approves it before PayPal is called.`,
    snapshot: await loadSnapshot(shop),
    orderId: input.orderId,
    refund: {
      ...refundStateFromRow(order, decision.amountCents),
      status: "refund_proposed",
    },
  };
}
