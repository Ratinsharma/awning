import { getSql, type Sql } from "@/lib/db";
import {
  moneyPathDecision,
  paypalRequestIdFor,
  stockShortfalls,
  verifyRefundDecision,
} from "@/lib/money-core";
import { approvalUrl, createCheckout, getSandboxCreds, refundCapture } from "@/lib/paypal.server";
import { authorize } from "@/lib/rules";
import { totalsMatch } from "@/lib/paypal-id";
import { signBody } from "@/lib/sign";
import { asLines, loadSnapshot, logEvent, recentCount } from "@/infra/db/shop-repo";
import { orderKey, parkNeedsAttention, readIntent, requestIdForOrder } from "./order-shared";
import { expireIfStale } from "./approvals";
import { auditOrderEvent } from "./audit";
import {
  encodeRefundPending,
  parseRefundProposal,
  partialRefundDecision,
  refundStatusAfter,
  type RefundState,
} from "./owner-core";
import { refundStateFromRow } from "./refunds";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/**
 * Owner approval use cases: over-limit release + (partial) refund execution.
 * Decline/edit/expiry live in approvals.ts, proposals in refunds.ts,
 * needs_attention routing in attention.ts.
 */

export async function approveOwner(orderId: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  log("info", "order.owner_approve.start", { shop, orderId });
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  if (order.status === "refund_proposed" || order.status === "refund_pending") {
    return executeRefund(orderId, order, shop);
  }
  if (order.status === "owner_review") {
    if (await expireIfStale(sql, shop, order)) {
      return {
        ok: false,
        summary:
          "That approval had expired, so the order was closed instead of released. PayPal was not called.",
        code: "approval_expired",
        snapshot: await loadSnapshot(shop),
        orderId,
      };
    }
    return releaseOverLimit(orderId, order, shop);
  }
  if (order.status === "needs_attention") {
    // Deliberate retry exits from needs_attention, routed by the reason the
    // order parked. Capture-attention retries go through captureShop
    // (re-verification), not owner approval.
    const reason = String(order.attention_reason ?? "");
    if (reason.startsWith("refund_")) return executeRefund(orderId, order, shop);
    if (reason.startsWith("release_")) return releaseOverLimit(orderId, order, shop);
    return {
      ok: false,
      summary: `Order needs attention (${reason || "unknown"}). Reconnect sandbox keys if needed, then retry capture; owner approval alone cannot clear it.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  return {
    ok: false,
    summary: "Nothing on that order is waiting for the owner.",
    snapshot: await loadSnapshot(shop),
    orderId,
  };
}

async function releaseOverLimit(
  orderId: string,
  order: Record<string, unknown>,
  shop: string,
): Promise<Action> {
  const sql = await getSql();
  const snapshot = await loadSnapshot(shop);
  const stored = asLines(order.lines_json);
  const lines = stored.map((line) => {
    const product = snapshot.products.find((item) => item.sku === line.sku);
    return {
      ...line,
      allergens: product?.allergens ?? [],
      leadHours: product?.leadHours ?? 0,
    };
  });
  const intent = readIntent(order.intent_json);
  const decision = authorize({
    rules: snapshot.shop.rules.filter((rule) => rule.type !== "max_qty"),
    lines,
    notes: String(order.notes ?? ""),
    pickupAt: intent.pickupAt,
    recentOrders: await recentCount(sql, shop),
    intent: { nutFree: intent.nutFree },
  });
  if (!decision.ok) {
    await sql`update orders set status = 'blocked', blocked_rule = ${decision.ruleId}, attention_reason = null where id = ${orderId}`;
    await logEvent(sql, shop, String(order.agent_name), "blocked", decision.reason);
    return { ok: false, summary: decision.reason, snapshot: await loadSnapshot(shop), orderId };
  }
  const totalCents = Number(order.total_cents);
  if (!totalsMatch(lines, totalCents)) {
    return {
      ok: false,
      summary: "Order total does not match quantity × price.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  const shortfalls = stockShortfalls(
    stored,
    new Map(snapshot.products.map((product) => [product.sku, product.stock])),
  );
  if (shortfalls.length > 0) {
    return {
      ok: false,
      summary: `Not enough stock to release this order (${shortfalls
        .map((row) => `${row.sku}: asked ${row.requested}, ${row.available} left`)
        .join("; ")}). It stays in owner review.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  // Mode was fixed when the order was placed and is never rewritten here:
  // a live order whose keys were disconnected parks in needs_attention
  // instead of becoming a replay order, and a replay order stays replay
  // even if keys were connected in the meantime.
  const mode = order.mode === "live" ? "live" : "replay";
  const creds = getSandboxCreds();
  if (mode === "live" && !creds) {
    await parkNeedsAttention(sql, shop, order, "release_missing_credentials");
    return {
      ok: false,
      summary:
        "This order was placed in live mode but sandbox keys are not connected. Parked in needs_attention; it was not converted to replay.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  let paypalOrderId = `REPLAY-${orderId.slice(0, 8).toUpperCase()}`;
  let approve: string | null = null;
  if (mode === "live") {
    const created = await createCheckout({
      creds: creds!,
      orderId,
      lines: stored,
      totalCents,
      requestId: requestIdForOrder(shop, order, "create_order"),
    });
    if (!created.ok || !created.body.id) {
      return {
        ok: false,
        summary: created.ok ? "PayPal did not return an order id." : created.summary,
        snapshot: await loadSnapshot(shop),
        orderId,
      };
    }
    paypalOrderId = created.body.id;
    approve = approvalUrl(created.body);
  }
  const signature = signBody({ orderId, lines: stored, totalCents, approved: true });
  await sql`update orders set
    status = 'awaiting_approval',
    paypal_order_id = ${paypalOrderId},
    cart_signature = ${signature},
    blocked_rule = null,
    attention_reason = null
    where id = ${orderId}`;
  await auditOrderEvent(sql, {
    shop,
    orderId,
    kind: "approval_approved",
    fromState: String(order.status),
    toState: "awaiting_approval",
    reason: JSON.stringify({ totalCents, mode, paypalOrderId }),
  });
  const summary =
    mode === "live"
      ? "Owner approved. PayPal order created. The buyer still has to approve it."
      : "Owner approved. Replay order created. PayPal was not called.";
  return { ok: true, summary, snapshot: await loadSnapshot(shop), orderId, approveUrl: approve };
}

/**
 * The live refund proposal for an order: the amount encoded in
 * attention_reason (refunds.ts), falling back to the latest audited
 * proposal when parking in needs_attention overwrote attention_reason.
 * Null = legacy status-only proposal (refundShop): refund all remaining.
 */
async function liveRefundProposal(
  sql: Sql,
  shop: string,
  order: Record<string, unknown>,
): Promise<{ amountCents: number; proposalId: string } | null> {
  const encoded = parseRefundProposal(
    order.attention_reason ? String(order.attention_reason) : null,
  );
  if (encoded) return encoded;
  const rows = await sql<{ kind: string; reason: string | null }>`
    select kind, reason from order_events
    where shop_id = ${shop} and order_id = ${String(order.id)}
      and kind in ('refund_proposed', 'refund_declined', 'refund_executed')
    order by id desc limit 1`;
  const latest = rows[0];
  if (!latest || latest.kind !== "refund_proposed" || !latest.reason) return null;
  try {
    const detail = JSON.parse(latest.reason) as {
      amountCents?: unknown;
      proposalId?: unknown;
    };
    if (
      Number.isSafeInteger(detail.amountCents) &&
      (detail.amountCents as number) > 0 &&
      typeof detail.proposalId === "string"
    ) {
      return { amountCents: detail.amountCents as number, proposalId: detail.proposalId };
    }
  } catch {
    // Malformed audit detail: fall through to refund-all-remaining.
  }
  return null;
}

async function executeRefund(
  orderId: string,
  order: Record<string, unknown>,
  shop: string,
): Promise<Action> {
  const sql = await getSql();
  const creds = getSandboxCreds();
  const captureId = String(order.paypal_capture_id ?? "");
  const capturedCents = Number(order.total_cents);
  const refundedBefore = Number(order.refunded_cents ?? 0);
  const proposal = await liveRefundProposal(sql, shop, order);
  const amountDecision = partialRefundDecision({
    capturedCents,
    refundedCents: refundedBefore,
    amountCents: proposal?.amountCents,
  });
  if (!amountDecision.ok) {
    // Proposal no longer fits captured - refunded (e.g. already fully
    // refunded). Refuse without touching state or calling PayPal.
    return {
      ok: false,
      summary: amountDecision.summary,
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundStateFromRow(order, proposal?.amountCents ?? null),
    };
  }
  const amountCents = amountDecision.amountCents;
  const proposalId = proposal?.proposalId ?? "legacy-full";
  const toStatus = refundStatusAfter({
    capturedCents,
    refundedBeforeCents: refundedBefore,
    amountCents,
    hasTracker: Boolean(order.tracker_id),
  });
  const refundAfter = (status: string): RefundState => ({
    ...refundStateFromRow(order),
    status,
    refundedCents: refundedBefore + amountCents,
    remainingCents: amountDecision.remainingAfterCents,
    proposedAmountCents: null,
  });
  // Record a COMPLETED refund exactly once: CAS on refunded_cents so a
  // concurrent approve/retry that already applied it cannot add it twice.
  const recordCompleted = async (refundId: string | null): Promise<boolean> => {
    const claimed = await sql<{ id: string }>`
      update orders set status = ${toStatus},
        refunded_cents = refunded_cents + ${amountCents},
        paypal_refund_id = coalesce(${refundId}, paypal_refund_id),
        attention_reason = null
      where id = ${orderId} and shop_id = ${shop}
        and refunded_cents = ${refundedBefore}
        and status in ('refund_proposed', 'refund_pending', 'needs_attention')
      returning id`;
    if (claimed.length === 0) return false;
    await auditOrderEvent(sql, {
      shop,
      orderId,
      kind: "refund_executed",
      fromState: String(order.status),
      toState: toStatus,
      reason: JSON.stringify({
        amountCents,
        proposalId,
        refundId,
        refundedCents: refundedBefore + amountCents,
        remainingCents: amountDecision.remainingAfterCents,
      }),
      idempotencyKey: proposalId,
    });
    return true;
  };
  const decision = moneyPathDecision({
    orderMode: order.mode === "live" ? "live" : "replay",
    hasCredentials: Boolean(creds),
    paypalOrderId: order.paypal_order_id ? String(order.paypal_order_id) : null,
    paypalCaptureId: captureId || null,
    operation: "refund",
  });
  if (decision.action === "needs_attention") {
    // Fail closed: never mark a live order refunded via replay. The
    // proposal amount survives in order_events for the retry.
    await parkNeedsAttention(sql, shop, order, decision.reason);
    return {
      ok: false,
      summary:
        decision.reason === "refund_missing_credentials"
          ? "This is a live PayPal order but sandbox keys are not connected. Parked in needs_attention; no refund was made and the order was not converted to replay."
          : `Refund parked in needs_attention (${decision.reason}). No refund was made.`,
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundStateFromRow(order, amountCents),
    };
  }
  if (decision.action === "replay") {
    const recorded = await recordCompleted(null);
    return {
      ok: true,
      summary: !recorded
        ? "That refund was already recorded. No second refund was made."
        : amountDecision.fullyRefunded
          ? "Owner approved. Replay refund. PayPal was not called."
          : `Owner approved. Replay partial refund of ${amountCents} cents (${amountDecision.remainingAfterCents} cents still refundable). PayPal was not called.`,
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundAfter(toStatus),
    };
  }
  if (!captureId) {
    await parkNeedsAttention(sql, shop, order, "refund_missing_capture");
    return {
      ok: false,
      summary: "Live order has no capture id to refund. Parked in needs_attention.",
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundStateFromRow(order, amountCents),
    };
  }
  // Stable request id per proposal: retries of THIS refund dedupe at
  // PayPal, while the next partial refund (new proposal) gets a fresh id
  // instead of being deduped into the first one. A first, full refund
  // keeps the legacy id so a pre-Phase-5 attempt with unknown outcome
  // still dedupes against itself.
  const requestId =
    refundedBefore === 0 && amountDecision.fullyRefunded
      ? requestIdForOrder(shop, order, "refund_capture")
      : paypalRequestIdFor(
          shop,
          `${orderKey(order)}:refund:${proposalId}:${amountCents}`,
          "refund_capture",
        );
  const refunded = await refundCapture(
    creds!,
    captureId,
    amountCents,
    String(order.currency),
    requestId,
  );
  if (!refunded.ok) {
    // Unknown outcome (timeout/5xx): leave the status retryable. The stable
    // PayPal-Request-Id makes the retry safe.
    return {
      ok: false,
      summary: refunded.summary,
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundStateFromRow(order, amountCents),
    };
  }
  const verdict = verifyRefundDecision({
    refundStatus: refunded.body.status,
    amountValue: refunded.body.amount?.value,
    amountCurrency: refunded.body.amount?.currency_code,
    expectedTotalCents: amountCents,
    expectedCurrency: String(order.currency),
  });
  if (verdict.action === "pending") {
    await sql`update orders set status = 'refund_pending',
      paypal_refund_id = coalesce(${refunded.body.id ?? null}, paypal_refund_id),
      attention_reason = ${encodeRefundPending(amountCents, proposalId)} where id = ${orderId}`;
    await auditOrderEvent(sql, {
      shop,
      orderId,
      kind: "refund_pending",
      fromState: String(order.status),
      toState: "refund_pending",
      reason: JSON.stringify({ amountCents, proposalId, refundId: refunded.body.id ?? null }),
      idempotencyKey: proposalId,
    });
    return {
      ok: true,
      summary:
        `PayPal refund ${refunded.body.id ?? ""} is PENDING, not yet refunded. Re-check from the owner card.`.trim(),
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: { ...refundStateFromRow(order, amountCents), status: "refund_pending" },
    };
  }
  if (verdict.action === "needs_attention") {
    await parkNeedsAttention(sql, shop, order, verdict.reason, { refundId: refunded.body.id });
    return {
      ok: false,
      summary:
        `Refund ${refunded.body.id ?? ""} did not verify (${verdict.reason}). Parked in needs_attention; the order is not marked refunded.`.trim(),
      snapshot: await loadSnapshot(shop),
      orderId,
      refund: refundStateFromRow(order, amountCents),
    };
  }
  const recorded = await recordCompleted(refunded.body.id ?? null);
  if (recorded) {
    await logEvent(sql, shop, String(order.agent_name), "refunded", refunded.body.id ?? captureId);
  }
  return {
    ok: true,
    summary: !recorded
      ? "That refund was already recorded. No second refund was made."
      : amountDecision.fullyRefunded
        ? `PayPal confirmed refund ${refunded.body.id ?? ""} COMPLETED for the full remaining amount.`.trim()
        : `PayPal confirmed partial refund ${refunded.body.id ?? ""} COMPLETED for ${amountCents} cents (${amountDecision.remainingAfterCents} cents still refundable).`.trim(),
    snapshot: await loadSnapshot(shop),
    orderId,
    refund: refundAfter(toStatus),
  };
}
