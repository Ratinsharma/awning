import { getSql, type Sql } from "@/lib/db";
import { stockShortfalls } from "@/lib/money-core";
import { authorize } from "@/lib/rules";
import { asLines, loadSnapshot } from "@/infra/db/shop-repo";
import { auditOrderEvent } from "./audit";
import { readIntent } from "./order-shared";
import {
  approvalExpiry,
  applyLineEdits,
  cleanReason,
  declineDecision,
  type LineEdit,
  type RefundState,
} from "./owner-core";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/**
 * Owner approval-card backends (Phase 5 Team C): decline, edit, expiry.
 * Approve itself stays in owner.ts (releaseOverLimit / executeRefund);
 * these are the other exits from the same card. Every transition is a CAS
 * on the status read, so a double-tap or a racing approve/decline cannot
 * both win, and every outcome is audited in order_events.
 *
 * Wiring (coordinator): owner-gated server fns declineApproval /
 * editApproval / expireApprovals in awning.functions.ts calling
 * declineOwner / editOwnerApproval / expireStaleApprovals below, following
 * the approveOwnerStep pattern (requireOwner + zod validator). UI:
 * today.tsx onDecline/onEdit call them instead of setting local notes.
 */

export type DeclineOwnerInput = {
  orderId: string;
  /** Optional owner reason, stored on the order + audit (buyer-visible copy is UI's). */
  reason?: string;
  shopSlug?: string;
  now?: Date;
};

export type EditOwnerApprovalInput = {
  orderId: string;
  /** Quantity edits; qty 0 removes a line. Prices re-read from the catalog. */
  lines?: LineEdit[];
  /** New pickup time (ISO), or null to clear it. Omit to leave unchanged. */
  pickupAt?: string | null;
  shopSlug?: string;
  now?: Date;
};

async function loadOrder(sql: Sql, shop: string, orderId: string) {
  const rows = await sql<
    Record<string, unknown>
  >`select * from orders where id = ${orderId} and shop_id = ${shop}`;
  return rows[0] ?? null;
}

function refundStateOf(order: Record<string, unknown>): RefundState {
  const capturedCents = Number(order.total_cents);
  const refundedCents = Number(order.refunded_cents ?? 0);
  return {
    orderId: String(order.id),
    status: String(order.status),
    capturedCents,
    refundedCents,
    remainingCents: Math.max(0, capturedCents - refundedCents),
    proposedAmountCents: null,
    currency: String(order.currency),
  };
}

/**
 * If this owner_review order has outlived APPROVAL_TTL_MS, expire it
 * (blocked / owner_expired, audited) and return true. Shared by approve
 * (owner.ts), decline and edit so a stale card can never be acted on
 * as if it were fresh. CAS-guarded: a racing transition wins instead.
 */
export async function expireIfStale(
  sql: Sql,
  shop: string,
  order: Record<string, unknown>,
  now: Date = new Date(),
): Promise<boolean> {
  const expiry = approvalExpiry({
    status: String(order.status),
    createdAt: order.created_at as string | Date | null,
    now,
  });
  if (expiry.action !== "expired") return false;
  const orderId = String(order.id);
  const claimed = await sql<{ id: string }>`
    update orders set status = 'blocked', blocked_rule = 'owner_expired',
      attention_reason = 'approval_expired'
    where id = ${orderId} and shop_id = ${shop} and status = 'owner_review'
    returning id`;
  if (claimed.length === 0) return false;
  await auditOrderEvent(sql, {
    shop,
    orderId,
    actor: "system",
    kind: "approval_expired",
    fromState: "owner_review",
    toState: "blocked",
    reason: `No owner decision by ${expiry.expiresAt}; order expired without PayPal being called.`,
  });
  log("info", "order.approval_expired", { shop, orderId });
  return true;
}

/** Sweep every stale owner_review order for a shop (cron/manual wiring). */
export async function expireStaleApprovals(
  shopSlug?: string,
  now: Date = new Date(),
): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  const rows = await sql<Record<string, unknown>>`
    select * from orders
    where shop_id = ${shop} and status = 'owner_review'
    order by created_at asc limit 100`;
  const expired: string[] = [];
  for (const order of rows) {
    if (await expireIfStale(sql, shop, order, now)) expired.push(String(order.id));
  }
  return {
    ok: true,
    summary: expired.length
      ? `Expired ${expired.length} stale approval${expired.length === 1 ? "" : "s"}. No money moved.`
      : "No approvals have expired.",
    detail: expired.join(", ") || undefined,
    code: "approvals_expired",
    snapshot: await loadSnapshot(shop),
  };
}

/**
 * Decline an approval card. owner_review -> blocked/owner_declined (PayPal
 * was never called); refund_proposed -> back to captured/tracked with the
 * proposal withdrawn (no money moves). In-flight money states refuse.
 */
export async function declineOwner(input: DeclineOwnerInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const now = input.now ?? new Date();
  const reason = cleanReason(input.reason);
  log("info", "order.owner_decline.start", { shop, orderId: input.orderId });
  const sql = await getSql();
  const order = await loadOrder(sql, shop, input.orderId);
  if (!order) {
    return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  }
  if (await expireIfStale(sql, shop, order, now)) {
    return {
      ok: true,
      summary:
        "That approval had already expired, so the order was closed without PayPal being called.",
      code: "approval_expired",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  const fromStatus = String(order.status);
  const decision = declineDecision({
    status: fromStatus,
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
  const claimed = await sql<{ id: string }>`
    update orders set
      status = ${decision.toStatus},
      blocked_rule = ${decision.blockedRule},
      attention_reason = ${decision.toStatus === "blocked" ? reason || null : null}
    where id = ${input.orderId} and shop_id = ${shop} and status = ${fromStatus}
    returning id`;
  if (claimed.length === 0) {
    return {
      ok: false,
      summary: "That order changed while you were deciding. Refresh and check it again.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  const isRefund = fromStatus === "refund_proposed";
  await auditOrderEvent(sql, {
    shop,
    orderId: input.orderId,
    kind: isRefund ? "refund_declined" : "approval_declined",
    fromState: fromStatus,
    toState: decision.toStatus,
    reason: reason || null,
  });
  return {
    ok: true,
    summary: isRefund
      ? "Refund declined. The order is back in the pickup queue and no money moved."
      : "Order declined. PayPal was not called and no money moved.",
    snapshot: await loadSnapshot(shop),
    orderId: input.orderId,
    ...(isRefund ? { refund: { ...refundStateOf(order), status: decision.toStatus } } : {}),
  };
}

/**
 * Edit an owner_review order (quantities and/or pickup time) without
 * approving it. The edited cart is re-checked against every rule except
 * the owner-limit ones that put it in review (max_qty) and the placement
 * rate limit (editing places no new order); nut-free intent, spend cap,
 * discount notes and lead times still bind, and stock must cover it.
 * Prices are re-read from the catalog. The order stays in owner_review
 * for an explicit approve/decline of the edited version.
 */
export async function editOwnerApproval(input: EditOwnerApprovalInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const now = input.now ?? new Date();
  log("info", "order.owner_edit.start", { shop, orderId: input.orderId });
  if (!input.lines?.length && input.pickupAt === undefined) {
    return {
      ok: false,
      summary: "Nothing to edit: pass line quantities and/or a pickup time.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  let pickupAt: Date | null | undefined;
  if (input.pickupAt !== undefined) {
    pickupAt = input.pickupAt === null ? null : new Date(input.pickupAt);
    if (pickupAt && Number.isNaN(pickupAt.getTime())) {
      return {
        ok: false,
        summary: "Pickup time is not a valid date/time.",
        snapshot: await loadSnapshot(shop),
        orderId: input.orderId,
      };
    }
    if (pickupAt && pickupAt.getTime() < now.getTime()) {
      return {
        ok: false,
        summary: "Pickup time is in the past.",
        snapshot: await loadSnapshot(shop),
        orderId: input.orderId,
      };
    }
  }
  const sql = await getSql();
  const order = await loadOrder(sql, shop, input.orderId);
  if (!order) {
    return { ok: false, summary: "No such order.", snapshot: await loadSnapshot(shop) };
  }
  if (await expireIfStale(sql, shop, order, now)) {
    return {
      ok: false,
      summary: "That approval had expired, so the order was closed instead of edited.",
      code: "approval_expired",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  if (order.status !== "owner_review") {
    return {
      ok: false,
      summary: "Only an order waiting for the owner can be edited.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  const snapshot = await loadSnapshot(shop);
  const beforeLines = asLines(order.lines_json);
  const beforeTotal = Number(order.total_cents);
  let lines = beforeLines;
  let totalCents = beforeTotal;
  if (input.lines?.length) {
    const edited = applyLineEdits({
      lines: beforeLines,
      edits: input.lines,
      catalog: snapshot.products,
    });
    if (!edited.ok) {
      return {
        ok: false,
        summary: edited.summary,
        snapshot,
        orderId: input.orderId,
      };
    }
    lines = edited.lines;
    totalCents = edited.totalCents;
  }
  const intent = readIntent(order.intent_json);
  const nextPickupAt = pickupAt === undefined ? intent.pickupAt : pickupAt;
  const cartLines = lines.map((line) => {
    const product = snapshot.products.find((item) => item.sku === line.sku);
    return {
      ...line,
      allergens: product?.allergens ?? [],
      leadHours: product?.leadHours ?? 0,
    };
  });
  const decision = authorize({
    rules: snapshot.shop.rules.filter(
      (rule) => rule.type !== "max_qty" && rule.type !== "max_per_minute",
    ),
    lines: cartLines,
    notes: String(order.notes ?? ""),
    pickupAt: nextPickupAt,
    now,
    recentOrders: 0,
    intent: { nutFree: intent.nutFree },
  });
  if (!decision.ok) {
    return {
      ok: false,
      summary: `That edit breaks a rule and was not saved: ${decision.reason}`,
      snapshot,
      orderId: input.orderId,
    };
  }
  const shortfalls = stockShortfalls(
    lines,
    new Map(snapshot.products.map((product) => [product.sku, product.stock])),
  );
  if (shortfalls.length > 0) {
    return {
      ok: false,
      summary: `Not enough stock for that edit (${shortfalls
        .map((row) => `${row.sku}: asked ${row.requested}, ${row.available} left`)
        .join("; ")}). Nothing was changed.`,
      snapshot,
      orderId: input.orderId,
    };
  }
  const rawIntent =
    order.intent_json && typeof order.intent_json === "object"
      ? (order.intent_json as Record<string, unknown>)
      : {};
  const nextIntent = {
    ...rawIntent,
    nutFree: intent.nutFree,
    pickupAt: nextPickupAt?.toISOString() ?? null,
  };
  const claimed = await sql<{ id: string }>`
    update orders set
      lines_json = ${JSON.stringify(lines)}::jsonb,
      total_cents = ${totalCents},
      intent_json = ${JSON.stringify(nextIntent)}::jsonb
    where id = ${input.orderId} and shop_id = ${shop}
      and status = 'owner_review' and total_cents = ${beforeTotal}
    returning id`;
  if (claimed.length === 0) {
    return {
      ok: false,
      summary: "That order changed while you were editing. Refresh and check it again.",
      snapshot: await loadSnapshot(shop),
      orderId: input.orderId,
    };
  }
  await auditOrderEvent(sql, {
    shop,
    orderId: input.orderId,
    kind: "approval_edited",
    fromState: "owner_review",
    toState: "owner_review",
    reason: JSON.stringify({
      before: {
        lines: beforeLines,
        totalCents: beforeTotal,
        pickupAt: intent.pickupAt?.toISOString() ?? null,
      },
      after: { lines, totalCents, pickupAt: nextPickupAt?.toISOString() ?? null },
    }),
  });
  return {
    ok: true,
    summary:
      "Order edited. It is still waiting for your OK — approve or decline the edited version.",
    snapshot: await loadSnapshot(shop),
    orderId: input.orderId,
  };
}
