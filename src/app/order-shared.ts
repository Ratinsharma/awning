import type { Sql } from "@/lib/db";
import { paypalRequestIdFor, type MoneyOperation } from "@/lib/money-core";
import { logEvent } from "@/infra/db/shop-repo";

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
  await sql`update orders set
    status = 'needs_attention',
    attention_reason = ${reason},
    paypal_capture_id = coalesce(${evidence.captureId ?? null}, paypal_capture_id),
    paypal_refund_id = coalesce(${evidence.refundId ?? null}, paypal_refund_id)
    where id = ${orderId} and shop_id = ${shop}`;
  await logEvent(sql, shop, String(order.agent_name ?? "guest"), "needs_attention", reason);
}

/**
 * Decrement stock for a verified capture. Each line is a guarded UPDATE
 * (stock >= qty) so stock can never go negative; returns the SKUs that
 * could not be decremented. Callers claim the captured transition first
 * (CAS on status) so concurrent captures cannot decrement twice.
 * Deferred: wrapping claim + decrement in one DB transaction needs a
 * transaction surface on Sql (Phase 1 outbox/ledger work).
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
