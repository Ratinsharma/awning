import type { Sql } from "@/lib/db";
import { paypalRequestIdFor, type MoneyOperation } from "@/lib/money-core";
import { logEvent } from "@/infra/db/shop-repo";
import { transitionOrderWithTrail } from "@/infra/money/persist";
import { BlockedDelivery, drainOutboxDb } from "@/infra/money/outbox";
import { log } from "./log";

/** Shared order helpers: request ids, needs-attention parking, intent parse. */

export function orderKey(order: Record<string, unknown>): string {
  return order.idempotency_key ? String(order.idempotency_key) : String(order.id);
}

export function requestIdForOrder(
  shop: string,
  order: Record<string, unknown>,
  operation: MoneyOperation,
): string {
  return paypalRequestIdFor(shop, orderKey(order), operation);
}

/**
 * Park an order in needs_attention. Mode is deliberately NOT touched:
 * a live order stays live and a replay order stays replay, whatever went
 * wrong. Exit is a deliberate retry (capture/refund/owner approval) once
 * the cause is fixed, never a silent fallback.
 */
export async function parkNeedsAttention(
  sql: Sql,
  shop: string,
  order: Record<string, unknown>,
  reason: string,
  evidence: { captureId?: string; refundId?: string } = {},
): Promise<void> {
  const orderId = String(order.id);
  // Status + order_events + outbox in one atomic statement (persist.ts).
  // No ledger posting: parking means money state is unverified.
  await transitionOrderWithTrail(sql, {
    shopId: shop,
    orderId,
    fromStates: [String(order.status ?? ""), "awaiting_approval", "capture_pending", "captured",
      "tracked", "owner_review", "refund_proposed", "refund_pending", "needs_attention"],
    set: {
      status: "needs_attention",
      attentionReason: reason,
      paypalCaptureId: evidence.captureId ?? null,
      paypalRefundId: evidence.refundId ?? null,
    },
    coalesceCaptureId: true,
    coalesceRefundId: true,
    trail: {
      event: {
        actor: "system", kind: "needs_attention",
        fromState: String(order.status ?? "") || null, toState: "needs_attention",
        reason, dedupeKey: reason,
      },
      outbox: {
        kind: "order.needs_attention",
        payload: { orderId, reason, mode: order.mode === "live" ? "live" : "replay" },
        dedupeKey: reason,
      },
    },
  });
  await logEvent(sql, shop, String(order.agent_name ?? "guest"), "needs_attention", reason);
}

/**
 * Decrement stock for a verified capture. Each line is a guarded UPDATE
 * (stock >= qty) so stock can never go negative; returns the SKUs that
 * could not be decremented. Callers claim the captured transition first
 * (CAS on status) so concurrent captures cannot decrement twice.
 * Deferred: wrapping claim + decrement in one DB transaction needs a
 * transaction surface on Sql; claim+ledger+event+outbox are one
 * statement (persist.ts), stock decrement remains a following guarded
 * update whose shortfall parks the order (money already taken).
 */

export function readIntent(value: unknown): { nutFree: boolean; pickupAt: Date | null } {
  const raw = typeof value === "string" ? safeJson(value) : value;
  if (!raw || typeof raw !== "object") return { nutFree: false, pickupAt: null };
  const row = raw as { nutFree?: boolean; pickupAt?: string | null };
  const pickup = row.pickupAt ? new Date(row.pickupAt) : null;
  return {
    nutFree: Boolean(row.nutFree),
    pickupAt: pickup && !Number.isNaN(pickup.getTime()) ? pickup : null,
  };
}

export function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Best-effort outbox drain after a money transition. Internal order.*
 * rows are delivered to the structured log (the audit consumer that
 * exists today). waitlist.notify cannot be delivered: no WhatsApp/email
 * credentials and waitlist contacts are hash-only until envelope
 * encryption exists — those rows park as blocked, never dead-letter.
 * Never throws: a drain failure must not fail the order that caused it.
 */
export async function drainInternalOutbox(sql: Sql): Promise<void> {
  try {
    const result = await drainOutboxDb(sql, async (row) => {
      if (row.kind === "waitlist.notify") {
        throw new BlockedDelivery(
          "no WhatsApp/email credentials and waitlist contact is hash-only (no envelope-encryption key)",
        );
      }
      log("info", "outbox.delivered", { shop: row.shopId, kind: row.kind, outboxId: row.id });
    });
    if (result.dead > 0) log("warn", "outbox.dead", { dead: result.dead });
  } catch (error) {
    log("warn", "outbox.drain_failed", { error: error instanceof Error ? error.message : String(error) });
  }
}
