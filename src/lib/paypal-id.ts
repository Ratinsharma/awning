import { createHash } from "node:crypto";

/**
 * Legacy PayPal-Request-Id derivation for calls that have no client
 * idempotency key (catalog products, vault). Money operations on an order
 * (create/capture/refund/track) use paypalRequestIdFor in money-core.ts,
 * derived from shop + idempotency key + operation.
 */
export function paypalRequestId(runId: string, toolName: string, args: unknown): string {
  return createHash("sha256").update(runId + toolName + JSON.stringify(args)).digest("hex");
}

/**
 * Exact integer-cents check: sum of qty × unitCents must equal the frozen
 * total. No floats, no rounding — a one-cent drift is a mismatch, not a
 * rounding difference. Non-integer or negative inputs never match.
 */
export function totalsMatch(lines: { qty: number; unitCents: number }[], totalCents: number): boolean {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) return false;
  let sum = 0;
  for (const line of lines) {
    if (!Number.isSafeInteger(line.qty) || line.qty <= 0) return false;
    if (!Number.isSafeInteger(line.unitCents) || line.unitCents < 0) return false;
    sum += line.qty * line.unitCents;
    if (!Number.isSafeInteger(sum)) return false;
  }
  return sum === totalCents;
}
