import { getSql, type Sql } from "@/lib/db";
import { moneyPathDecision, verifyCaptureDecision } from "@/lib/money-core";
import {
  approvalUrl,
  captureCheckout,
  captureOf,
  getSandboxCreds,
  readCheckout,
  trackCheckout,
} from "@/lib/paypal.server";
import { signBody } from "@/lib/sign";
import { asLines, decrementStock, loadSnapshot, logEvent } from "@/infra/db/shop-repo";
import { parkNeedsAttention, requestIdForOrder } from "./order-shared";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/** Capture / pickup tracking / refund-proposal use cases (extracted). */

export async function captureShop(orderId: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  log("info", "order.capture.start", { shop, orderId });
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  if (order.status === "captured" || order.status === "tracked" || order.status === "refunded") {
    return { ok: true, summary: "Already captured.", snapshot: await loadSnapshot(shop), orderId };
  }
  // needs_attention / capture_pending are retryable: re-verification below
  // reads PayPal first and only captures when no capture exists yet, with
  // the same stable PayPal-Request-Id, so a retry cannot double-charge.
  if (
    order.status !== "awaiting_approval" &&
    order.status !== "capture_pending" &&
    order.status !== "needs_attention"
  ) {
    return {
      ok: false,
      summary: "That order is not waiting for a capture.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }

  const creds = getSandboxCreds();
  const paypalOrderId = String(order.paypal_order_id ?? "");
  const decision = moneyPathDecision({
    orderMode: order.mode === "live" ? "live" : "replay",
    hasCredentials: Boolean(creds),
    paypalOrderId: paypalOrderId || null,
    paypalCaptureId: order.paypal_capture_id ? String(order.paypal_capture_id) : null,
    operation: "capture",
  });
  if (decision.action === "needs_attention") {
    // Fail closed. A live order with disconnected credentials parks here;
    // it is never rewritten as a replay capture.
    await parkNeedsAttention(sql, shop, order, decision.reason);
    return {
      ok: false,
      summary:
        decision.reason === "capture_missing_credentials"
          ? "This is a live PayPal order but sandbox keys are not connected. Parked in needs_attention; nothing was captured and the order was not converted to replay."
          : `Order parked in needs_attention (${decision.reason}). Nothing was captured.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }

  if (decision.action === "replay") {
    const captureId = `REPLAY-CAP-${orderId.slice(0, 8).toUpperCase()}`;
    return claimCaptured(sql, shop, order, captureId, true);
  }

  // Live path (creds present, ids consistent — guaranteed by the decision).
  const current = await readCheckout(creds!, paypalOrderId);
  if (!current.ok)
    return { ok: false, summary: current.summary, snapshot: await loadSnapshot(shop), orderId };
  if (current.body.status === "CREATED") {
    if (order.status !== "awaiting_approval") {
      await sql`update orders set status = 'awaiting_approval', attention_reason = null where id = ${orderId}`;
    }
    return {
      ok: false,
      summary: "PayPal is still waiting for the Personal sandbox buyer to approve.",
      snapshot: await loadSnapshot(shop),
      orderId,
      approveUrl: approvalUrl(current.body),
    };
  }

  let capture = captureOf(current.body);
  if (!capture?.id) {
    if (current.body.status !== "APPROVED") {
      const reason = `capture_order_${String(current.body.status ?? "unknown").toLowerCase()}`;
      await parkNeedsAttention(sql, shop, order, reason);
      return {
        ok: false,
        summary: `PayPal order is ${current.body.status ?? "in an unknown state"}, not approved. Parked in needs_attention; nothing was captured.`,
        snapshot: await loadSnapshot(shop),
        orderId,
      };
    }
    const captured = await captureCheckout(
      creds!,
      paypalOrderId,
      requestIdForOrder(shop, order, "capture_order"),
    );
    if (!captured.ok)
      return { ok: false, summary: captured.summary, snapshot: await loadSnapshot(shop), orderId };
    capture = captureOf(captured.body);
    if (capture?.id && (!capture.status || !capture.amount)) {
      // Toolkit responses may omit status/amount: re-fetch from PayPal so
      // verification compares PayPal's stored capture, not an echo.
      const reread = await readCheckout(creds!, paypalOrderId);
      if (reread.ok) capture = captureOf(reread.body) ?? capture;
    }
  }
  if (!capture?.id) {
    await parkNeedsAttention(sql, shop, order, "capture_unverifiable");
    return {
      ok: false,
      summary:
        "PayPal did not return a capture id. Parked in needs_attention; the order is not marked captured.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }

  const verdict = verifyCaptureDecision({
    captureStatus: capture.status,
    amountValue: capture.amount?.value,
    amountCurrency: capture.amount?.currency_code,
    expectedTotalCents: Number(order.total_cents),
    expectedCurrency: String(order.currency),
  });
  if (verdict.action === "pending") {
    await sql`update orders set status = 'capture_pending', paypal_capture_id = ${capture.id},
      attention_reason = ${verdict.reason} where id = ${orderId}`;
    return {
      ok: false,
      summary: `PayPal capture ${capture.id} is PENDING, not captured. Re-check capture later; do not release goods yet.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (verdict.action === "needs_attention") {
    await parkNeedsAttention(sql, shop, order, verdict.reason, { captureId: capture.id });
    return {
      ok: false,
      summary: `Capture ${capture.id} did not verify (${verdict.reason}). Parked in needs_attention; the order is not marked captured.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  return claimCaptured(sql, shop, order, capture.id, false);
}

/**
 * Claim the captured transition exactly once (CAS on status), then
 * decrement stock. Mode is never rewritten. If stock cannot cover a
 * verified capture, the order parks in needs_attention with the capture id
 * recorded — money was taken, a human must resolve the shortfall.
 */
async function claimCaptured(
  sql: Sql,
  shop: string,
  order: Record<string, unknown>,
  captureId: string,
  replay: boolean,
): Promise<Action> {
  const orderId = String(order.id);
  const paypalOrderId = String(order.paypal_order_id ?? "");
  const receipt = signBody({
    orderId,
    paypalOrderId,
    captureId,
    ...(replay ? { replay: true } : {}),
  });
  const claimed = await sql<{ id: string }>`
    update orders set status = 'captured', paypal_capture_id = ${captureId},
      cart_signature = ${receipt}, attention_reason = null
    where id = ${orderId} and shop_id = ${shop}
      and status in ('awaiting_approval', 'capture_pending', 'needs_attention')
    returning id`;
  if (claimed.length === 0) {
    return { ok: true, summary: "Already captured.", snapshot: await loadSnapshot(shop), orderId };
  }
  const short = await decrementStock(sql, shop, asLines(order.lines_json));
  if (short.length > 0) {
    await parkNeedsAttention(sql, shop, order, "stock_shortfall_after_capture", { captureId });
    return {
      ok: false,
      summary: `${replay ? "Replay capture" : "Captured"} ${captureId}, but stock could not cover ${short.join(", ")}. Parked in needs_attention for the owner.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  await logEvent(sql, shop, String(order.agent_name), "captured", captureId);
  return {
    ok: true,
    summary: replay
      ? `Replay capture ${captureId}. Not a PayPal capture.`
      : `Captured ${captureId}.`,
    snapshot: await loadSnapshot(shop),
    orderId,
  };
}

export async function trackShop(orderId: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  if (order.status !== "captured" && order.status !== "tracked") {
    return {
      ok: false,
      summary: "Capture the order before adding pickup tracking.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  const lines = asLines(order.lines_json);
  const trackingNumber = `AWNING-${String(orderId).slice(0, 8).toUpperCase()}`;
  const creds = getSandboxCreds();
  const paypalOrderId = String(order.paypal_order_id ?? "");
  const captureId = String(order.paypal_capture_id ?? "");
  const decision = moneyPathDecision({
    orderMode: order.mode === "live" ? "live" : "replay",
    hasCredentials: Boolean(creds),
    paypalOrderId: paypalOrderId || null,
    paypalCaptureId: captureId || null,
    operation: "track",
  });
  if (decision.action === "needs_attention") {
    // Tracking moves no money, so fail closed with a typed error and no
    // state change (the captured order stays captured and retryable)
    // rather than rewriting a live order as replay tracking.
    return {
      ok: false,
      summary:
        decision.reason === "track_missing_credentials"
          ? "This is a live PayPal order but sandbox keys are not connected. Tracking was not added and the order was not converted to replay."
          : `Tracking refused (${decision.reason}). The order was not changed.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (decision.action === "live") {
    const tracked = await trackCheckout({
      creds: creds!,
      paypalOrderId,
      captureId,
      trackingNumber,
      lines,
      requestId: requestIdForOrder(shop, order, "track_order"),
    });
    if (!tracked.ok)
      return { ok: false, summary: tracked.summary, snapshot: await loadSnapshot(shop), orderId };
    const trackerId =
      tracked.body.purchase_units?.[0]?.shipping?.trackers?.[0]?.id ?? trackingNumber;
    await sql`update orders set status = 'tracked', tracking_number = ${trackingNumber}, tracker_id = ${trackerId} where id = ${orderId}`;
    return {
      ok: true,
      summary: `Tracking ${trackerId}.`,
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  const trackerId = `REPLAY-TRK-${trackingNumber}`;
  await sql`update orders set status = 'tracked', tracking_number = ${trackingNumber}, tracker_id = ${trackerId} where id = ${orderId}`;
  return {
    ok: true,
    summary: `Replay tracking ${trackerId}.`,
    snapshot: await loadSnapshot(shop),
    orderId,
  };
}

export async function refundShop(orderId: string, shopSlug?: string): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  const order = rows[0];
  if (!order) return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  if (order.status === "refund_proposed") {
    return {
      ok: true,
      summary: "Refund is waiting on the owner card.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (order.status === "refund_pending") {
    return {
      ok: true,
      summary:
        "Refund is PENDING at PayPal, not yet refunded. The owner can re-check it from the approval card.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  if (order.status !== "captured" && order.status !== "tracked") {
    return {
      ok: false,
      summary: "Only a captured order can be refunded.",
      snapshot: await loadSnapshot(shop),
      orderId,
    };
  }
  await sql`update orders set status = 'refund_proposed' where id = ${orderId}`;
  return {
    ok: true,
    summary: "Refund proposed. The owner approves it before PayPal is called.",
    snapshot: await loadSnapshot(shop),
    orderId,
  };
}
