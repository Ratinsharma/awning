import { getSql } from "@/lib/db";
import { moneyPathDecision, stockShortfalls, verifyRefundDecision } from "@/lib/money-core";
import { approvalUrl, createCheckout, getSandboxCreds, refundCapture } from "@/lib/paypal.server";
import { authorize } from "@/lib/rules";
import { totalsMatch } from "@/lib/paypal-id";
import { signBody } from "@/lib/sign";
import { asLines, loadSnapshot, logEvent, recentCount } from "@/infra/db/shop-repo";
import { parkNeedsAttention, readIntent, requestIdForOrder } from "./order-shared";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/** Owner approval use cases: over-limit release + refund execution. */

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
  if (order.status === "owner_review") return releaseOverLimit(orderId, order, shop);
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
  const summary =
    mode === "live"
      ? "Owner approved. PayPal order created. The buyer still has to approve it."
      : "Owner approved. Replay order created. PayPal was not called.";
  return { ok: true, summary, snapshot: await loadSnapshot(shop), orderId, approveUrl: approve };
}

async function executeRefund(
  orderId: string,
  order: Record<string, unknown>,
  shop: string,
): Promise<Action> {
  const sql = await getSql();
  const creds = getSandboxCreds();
  const captureId = String(order.paypal_capture_id ?? "");
  const decision = moneyPathDecision({
    orderMode: order.mode === "live" ? "live" : "replay",
    hasCredentials: Boolean(creds),
    paypalOrderId: order.paypal_order_id ? String(order.paypal_order_id) : null,
    paypalCaptureId: captureId || null,
    operation: "refund",
  });
  if (decision.action === "needs_attention") {
    // Fail closed: never mark a live order refunded via replay.
    await parkNeedsAttention(sql, shop, order, decision.reason);
    return {
      ok: false,
      summary:
        decision.reason === "refund_missing_credentials"
          ? "This is a live PayPal order but sandbox keys are not connected. Parked in needs_attention; no refund was made and the order was not converted to replay."
          : `Refund parked in needs_attention (${decision.reason}). No refund was made.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (decision.action === "replay") {
    await sql`update orders set status = 'refunded', attention_reason = null where id = ${orderId}`;
    return {
      ok: true,
      summary: "Owner approved. Replay refund. PayPal was not called.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (!captureId) {
    await parkNeedsAttention(sql, shop, order, "refund_missing_capture");
    return {
      ok: false,
      summary: "Live order has no capture id to refund. Parked in needs_attention.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  const refunded = await refundCapture(
    creds!,
    captureId,
    Number(order.total_cents),
    String(order.currency),
    // Same request id on every retry: PayPal dedupes instead of refunding twice.
    requestIdForOrder(shop, order, "refund_capture"),
  );
  if (!refunded.ok) {
    // Unknown outcome (timeout/5xx): leave the status retryable. The stable
    // PayPal-Request-Id makes the retry safe.
    return { ok: false, summary: refunded.summary, snapshot: await loadSnapshot(shop), orderId };
  }
  const verdict = verifyRefundDecision({
    refundStatus: refunded.body.status,
    amountValue: refunded.body.amount?.value,
    amountCurrency: refunded.body.amount?.currency_code,
    expectedTotalCents: Number(order.total_cents),
    expectedCurrency: String(order.currency),
  });
  if (verdict.action === "pending") {
    await sql`update orders set status = 'refund_pending',
      paypal_refund_id = coalesce(${refunded.body.id ?? null}, paypal_refund_id),
      attention_reason = ${verdict.reason} where id = ${orderId}`;
    return {
      ok: true,
      summary:
        `PayPal refund ${refunded.body.id ?? ""} is PENDING, not yet refunded. Re-check from the owner card.`.trim(),
      snapshot: await loadSnapshot(shop),
      orderId,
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
    };
  }
  await sql`update orders set status = 'refunded',
    paypal_refund_id = coalesce(${refunded.body.id ?? null}, paypal_refund_id),
    attention_reason = null where id = ${orderId}`;
  await logEvent(sql, shop, String(order.agent_name), "refunded", refunded.body.id ?? captureId);
  return {
    ok: true,
    summary:
      `PayPal confirmed refund ${refunded.body.id ?? ""} COMPLETED for the full order total.`.trim(),
    snapshot: await loadSnapshot(shop),
    orderId,
  };
}
