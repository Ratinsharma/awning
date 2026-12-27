import { createHash } from "node:crypto";

/**
 * Pure money-path decisions (Phase 0). No I/O, no DB, no PayPal calls:
 * shop.server.ts executes these decisions, money-core.test.ts pins them.
 *
 * Invariants encoded here:
 * - Idempotency is client-supplied. A retry with the same key must return the
 *   original order; the PayPal-Request-Id is derived deterministically from
 *   shop + key + operation so it is stable across retries and restarts.
 * - Replay is a separate universe. A live order whose credentials disappear
 *   parks in needs_attention; it is never silently rewritten as replay.
 * - "Captured"/"refunded" are only true when PayPal says COMPLETED and the
 *   amount + currency match the frozen order total exactly.
 */

export type OrderMode = "live" | "replay";
export type MoneyOperation = "create_order" | "capture_order" | "refund_capture" | "track_order";

/* ------------------------------ idempotency ------------------------------ */

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY_PATTERN.test(value);
}

/**
 * Resolve the idempotency key for one place_order call.
 *
 * Clients SHOULD supply their own key (UUIDv4 recommended) and reuse it on
 * every retry of the same logical order. When no key is supplied the server
 * generates one and returns it to the caller: that call is still recorded,
 * but a blind retry without the returned key is a new order — the server
 * cannot dedupe what the client will not name. Demo/UI callers that pass no
 * key keep working exactly as before.
 *
 * Throws on a malformed client key rather than silently replacing it:
 * silently minting a fresh key would defeat the dedupe the client asked for.
 */
export function resolveIdempotencyKey(
  supplied: string | null | undefined,
  generate: () => string = () => crypto.randomUUID(),
): { key: string; source: "client" | "server" } {
  if (supplied == null || supplied === "") return { key: generate(), source: "server" };
  const key = supplied.trim();
  if (!isValidIdempotencyKey(key)) {
    throw new Error(
      "idempotency_key must be 8-128 characters of letters, digits, '.', '_', ':' or '-' (a UUID works).",
    );
  }
  return { key, source: "client" };
}

/**
 * PayPal-Request-Id for one money operation. Deterministic in
 * (shop, idempotency key, operation): retries, restarts and the
 * toolkit->REST fallback all present the same id, so PayPal dedupes
 * instead of creating a second order/capture/refund. JSON encoding keeps
 * the tuple unambiguous even if a key contains separator characters.
 */
export function paypalRequestIdFor(shopId: string, idempotencyKey: string, operation: MoneyOperation): string {
  return createHash("sha256")
    .update(JSON.stringify(["awning:v1", shopId, idempotencyKey, operation]))
    .digest("hex");
}

/**
 * Fingerprint of the client's logical request, stored beside the key.
 * Same key + same fingerprint = retry, return the original order.
 * Same key + different fingerprint = client bug, reject; never guess
 * which order the client meant.
 */
export function idempotencyRequestHash(input: {
  query: string;
  notes?: string;
  useAlternatives?: boolean;
}): string {
  const canonical = JSON.stringify({
    query: input.query.trim().replace(/\s+/g, " ").toLowerCase(),
    notes: (input.notes ?? "").trim(),
    useAlternatives: Boolean(input.useAlternatives),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export type IdempotencyLookup =
  | { action: "new" }
  | { action: "return_original" }
  | { action: "conflict" };

export function idempotencyDecision(
  existing: { requestHash: string | null } | null,
  requestHash: string,
): IdempotencyLookup {
  if (!existing) return { action: "new" };
  // Legacy rows written before request hashes existed: the key alone is the
  // client's statement that this is the same logical order.
  if (existing.requestHash == null || existing.requestHash === requestHash) {
    return { action: "return_original" };
  }
  return { action: "conflict" };
}

/* --------------------------- replay quarantine --------------------------- */

export type MoneyPathDecision =
  | { action: "live" }
  | { action: "replay" }
  | { action: "needs_attention"; reason: string };

function isReplayId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith("REPLAY-");
}

/**
 * Decide how a capture/refund/track may proceed for an existing order.
 * The order's mode is fixed at creation and is never rewritten here:
 *
 * - live order + credentials present        -> live PayPal call
 * - live order + credentials gone           -> needs_attention (fail closed)
 * - replay order                            -> replay, even if credentials
 *   were connected later (a demo order must not become a real charge)
 * - mode and PayPal ids disagree            -> needs_attention (corrupt row;
 *   a human looks before money moves)
 */
export function moneyPathDecision(input: {
  orderMode: OrderMode;
  hasCredentials: boolean;
  paypalOrderId?: string | null;
  paypalCaptureId?: string | null;
  operation: "capture" | "refund" | "track";
}): MoneyPathDecision {
  const ids = [input.paypalOrderId, input.paypalCaptureId].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  if (input.orderMode === "live") {
    if (ids.some(isReplayId)) {
      return { action: "needs_attention", reason: `${input.operation}_mode_id_mismatch` };
    }
    if (!input.hasCredentials) {
      return { action: "needs_attention", reason: `${input.operation}_missing_credentials` };
    }
    return { action: "live" };
  }
  if (ids.some((id) => !isReplayId(id))) {
    return { action: "needs_attention", reason: `${input.operation}_mode_id_mismatch` };
  }
  return { action: "replay" };
}

/* ------------------------ capture/refund verification -------------------- */

/** Parse a PayPal amount value ("7.50") to integer cents; null if malformed. */
export function parseMoneyToCents(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "0").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

export type CaptureDecision =
  | { action: "captured" }
  | { action: "pending"; reason: string }
  | { action: "needs_attention"; reason: string };

/**
 * Only a COMPLETED capture for exactly the frozen total in the frozen
 * currency may mark an order captured. PENDING is its own state (money not
 * yet taken; re-verify later, never re-capture blindly). DECLINED/VOIDED/
 * FAILED, a missing/unparseable amount, or any amount/currency mismatch
 * parks the order in needs_attention with the capture id recorded as
 * evidence — goods are not released on an unverified capture.
 */
export function verifyCaptureDecision(input: {
  captureStatus: string | null | undefined;
  amountValue: string | null | undefined;
  amountCurrency: string | null | undefined;
  expectedTotalCents: number;
  expectedCurrency: string;
}): CaptureDecision {
  const status = (input.captureStatus ?? "").toUpperCase();
  if (!status) return { action: "needs_attention", reason: "capture_unverifiable" };
  if (status === "PENDING") return { action: "pending", reason: "capture_pending" };
  if (status !== "COMPLETED") {
    return { action: "needs_attention", reason: `capture_${status.toLowerCase()}` };
  }
  const cents = parseMoneyToCents(input.amountValue);
  if (cents == null) return { action: "needs_attention", reason: "capture_amount_unverifiable" };
  if ((input.amountCurrency ?? "").toUpperCase() !== input.expectedCurrency.toUpperCase()) {
    return { action: "needs_attention", reason: "capture_currency_mismatch" };
  }
  if (cents !== input.expectedTotalCents) {
    return { action: "needs_attention", reason: "capture_amount_mismatch" };
  }
  return { action: "captured" };
}

export type RefundDecision =
  | { action: "refunded" }
  | { action: "pending"; reason: string }
  | { action: "needs_attention"; reason: string };

/**
 * Same rule for refunds: only COMPLETED + exact amount + currency marks an
 * order refunded. PENDING parks in refund_pending (re-check with the same
 * PayPal-Request-Id; PayPal dedupes). Anything else is needs_attention —
 * never tell the buyer/owner money went back when PayPal did not say so.
 */
export function verifyRefundDecision(input: {
  refundStatus: string | null | undefined;
  amountValue: string | null | undefined;
  amountCurrency: string | null | undefined;
  expectedTotalCents: number;
  expectedCurrency: string;
}): RefundDecision {
  const status = (input.refundStatus ?? "").toUpperCase();
  if (!status) return { action: "needs_attention", reason: "refund_unverifiable" };
  if (status === "PENDING") return { action: "pending", reason: "refund_pending" };
  if (status !== "COMPLETED") {
    return { action: "needs_attention", reason: `refund_${status.toLowerCase()}` };
  }
  const cents = parseMoneyToCents(input.amountValue);
  if (cents == null) return { action: "needs_attention", reason: "refund_amount_unverifiable" };
  if ((input.amountCurrency ?? "").toUpperCase() !== input.expectedCurrency.toUpperCase()) {
    return { action: "needs_attention", reason: "refund_currency_mismatch" };
  }
  if (cents !== input.expectedTotalCents) {
    return { action: "needs_attention", reason: "refund_amount_mismatch" };
  }
  return { action: "refunded" };
}

/* --------------------------------- stock --------------------------------- */

export type StockLine = { sku: string; qty: number };

/** Aggregate quantities per SKU (a cart may repeat a SKU across lines). */
export function aggregateStockLines(lines: StockLine[]): StockLine[] {
  const bySku = new Map<string, number>();
  for (const line of lines) bySku.set(line.sku, (bySku.get(line.sku) ?? 0) + line.qty);
  return [...bySku.entries()].map(([sku, qty]) => ({ sku, qty }));
}

/**
 * Placement-time oversell check against current stock. This is the friendly
 * early refusal; the hard guard is the guarded UPDATE at capture time
 * (stock = stock - qty WHERE stock >= qty), which cannot go negative even
 * if two orders race past this check.
 */
export function stockShortfalls(
  lines: StockLine[],
  stockBySku: ReadonlyMap<string, number>,
): { sku: string; requested: number; available: number }[] {
  return aggregateStockLines(lines)
    .map((line) => ({
      sku: line.sku,
      requested: line.qty,
      available: stockBySku.get(line.sku) ?? 0,
    }))
    .filter((row) => row.requested > row.available);
}
