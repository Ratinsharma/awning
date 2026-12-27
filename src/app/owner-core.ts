import { EU_ALLERGENS, type Allergen } from "../domain/catalog.ts";

/**
 * Pure owner-action decisions (Phase 5 Team C): approval decline/edit/expiry,
 * shop pause, allergen edits, needs_attention routing, partial refunds.
 * No I/O, no DB, no PayPal — the service modules (approvals.ts, pause.ts,
 * catalog.ts, attention.ts, refunds.ts, owner.ts) execute these decisions,
 * app.test.ts pins them. Relative imports only so node --test can load this
 * file directly (the "@/…" alias is bundler-only).
 *
 * Schema reality these decisions are shaped by (migrations 0003/0004, owned
 * elsewhere — no new migration in this branch):
 * - orders.status CHECK allows only: blocked, owner_review,
 *   awaiting_approval, capture_pending, captured, tracked, refund_proposed,
 *   refund_pending, refunded, needs_attention. There is no declined /
 *   expired / partially_refunded / voided status in the DB (domain/order.ts
 *   names them, the CHECK does not), so terminal owner outcomes map onto
 *   'blocked' + blocked_rule, and partial-refund progress lives in
 *   orders.refunded_cents (0004) with the order returning to
 *   captured/tracked until the remainder is refunded.
 * - Audit: order_events (0004) for order transitions, agent_events for
 *   shop/product events (pause, allergen versions). Pause state is derived
 *   from the latest pause/resume event; see pause.ts.
 */

export { EU_ALLERGENS, type Allergen };

/* --------------------------- approval lifecycle -------------------------- */

/** How long an over-limit order waits for the owner before it expires. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type ApprovalExpiry =
  | { action: "pending"; expiresAt: string; ageMs: number }
  | { action: "expired"; expiresAt: string; ageMs: number }
  | { action: "not_waiting" };

/**
 * Expiry for an owner_review order, from its created_at. Only owner_review
 * expires: refund_proposed is money already captured (expiring it would
 * silently drop a refund the buyer may be owed), and needs_attention is
 * already parked for a human. An unparseable created_at never expires an
 * order on a guess — it stays pending for the owner to decide.
 */
export function approvalExpiry(input: {
  status: string;
  createdAt: string | Date | null | undefined;
  now: Date;
  ttlMs?: number;
}): ApprovalExpiry {
  if (input.status !== "owner_review") return { action: "not_waiting" };
  const created =
    input.createdAt instanceof Date ? input.createdAt : new Date(String(input.createdAt ?? ""));
  if (Number.isNaN(created.getTime())) {
    return {
      action: "pending",
      expiresAt: new Date(input.now.getTime() + (input.ttlMs ?? APPROVAL_TTL_MS)).toISOString(),
      ageMs: 0,
    };
  }
  const ttl = input.ttlMs ?? APPROVAL_TTL_MS;
  const expiresAt = new Date(created.getTime() + ttl);
  const ageMs = Math.max(0, input.now.getTime() - created.getTime());
  return input.now.getTime() >= expiresAt.getTime()
    ? { action: "expired", expiresAt: expiresAt.toISOString(), ageMs }
    : { action: "pending", expiresAt: expiresAt.toISOString(), ageMs };
}

export type DeclineDecision =
  | { ok: true; toStatus: "blocked"; blockedRule: "owner_declined" }
  | { ok: true; toStatus: "captured" | "tracked"; blockedRule: null }
  | { ok: false; summary: string };

/**
 * What declining an approval card does, by status:
 * - owner_review (over-limit, no money moved): terminal 'blocked' with
 *   blocked_rule 'owner_declined'. PayPal was never called for these.
 * - refund_proposed (money captured, refund not yet executed): the proposal
 *   is withdrawn and the order returns to the pickup queue
 *   (tracked if pickup tracking exists, else captured). No money moves.
 * - refund_pending / capture_pending: money is in flight at PayPal; a
 *   decline cannot un-send it, so it is refused — re-check instead.
 * - needs_attention: not a decline; use the attention retry/resolve surface.
 * - everything else: nothing is waiting for the owner.
 */
export function declineDecision(input: { status: string; hasTracker?: boolean }): DeclineDecision {
  switch (input.status) {
    case "owner_review":
      return { ok: true, toStatus: "blocked", blockedRule: "owner_declined" };
    case "refund_proposed":
      return { ok: true, toStatus: input.hasTracker ? "tracked" : "captured", blockedRule: null };
    case "refund_pending":
      return {
        ok: false,
        summary:
          "That refund is already PENDING at PayPal and cannot be declined. Re-check it from the approval card instead.",
      };
    case "capture_pending":
      return {
        ok: false,
        summary:
          "Payment for that order is being confirmed at PayPal and cannot be declined. Re-check capture instead.",
      };
    case "needs_attention":
      return {
        ok: false,
        summary:
          "That order needs attention, not a decline. Retry or resolve it from the needs-attention list.",
      };
    default:
      return { ok: false, summary: "Nothing on that order is waiting for the owner." };
  }
}

/** Owner-supplied free text (decline/pause/resolve reasons): trimmed, capped. */
export function cleanReason(value: unknown, max = 280): string {
  if (typeof value !== "string") return "";
  const printable = [...value]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f ? " " : char;
    })
    .join("");
  return printable.replace(/\s+/g, " ").trim().slice(0, max);
}

export type OrderLine = { sku: string; name: string; qty: number; unitCents: number };
export type LineEdit = { sku: string; qty: number };

export type EditLinesDecision =
  { ok: true; lines: OrderLine[]; totalCents: number } | { ok: false; summary: string };

/**
 * Apply owner quantity edits to an owner_review order's lines.
 * - qty 0 removes the line; qty must be a whole number 0..99.
 * - SKUs must already be on the order or exist in the catalog (adding a
 *   catalog item is allowed); unknown SKUs are refused, never invented.
 * - Prices/names are re-read from the CURRENT catalog, never trusted from
 *   the caller, and the total is recomputed. At least one line must remain
 *   and the total must stay positive (orders_total_cents_positive CHECK).
 * The edited order stays in owner_review: editing is not approving.
 */
export function applyLineEdits(input: {
  lines: OrderLine[];
  edits: LineEdit[];
  catalog: { sku: string; name: string; priceCents: number }[];
}): EditLinesDecision {
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    return { ok: false, summary: "No edits were supplied." };
  }
  const catalogBySku = new Map(input.catalog.map((item) => [item.sku, item]));
  const qtyBySku = new Map<string, number>();
  for (const line of input.lines) {
    qtyBySku.set(line.sku, (qtyBySku.get(line.sku) ?? 0) + line.qty);
  }
  const seen = new Set<string>();
  for (const edit of input.edits) {
    const sku = typeof edit?.sku === "string" ? edit.sku.trim() : "";
    if (!sku || seen.has(sku)) {
      return { ok: false, summary: "Each edited item must be named once." };
    }
    seen.add(sku);
    if (!Number.isSafeInteger(edit.qty) || edit.qty < 0 || edit.qty > 99) {
      return { ok: false, summary: `Quantity for ${sku} must be a whole number from 0 to 99.` };
    }
    if (!qtyBySku.has(sku) && !catalogBySku.has(sku)) {
      return { ok: false, summary: `${sku} is not on this order or the board.` };
    }
    if (edit.qty === 0) qtyBySku.delete(sku);
    else qtyBySku.set(sku, edit.qty);
  }
  if (qtyBySku.size === 0) {
    return {
      ok: false,
      summary: "An edit cannot remove every item. Decline the order instead.",
    };
  }
  const lines: OrderLine[] = [];
  for (const [sku, qty] of qtyBySku) {
    const product = catalogBySku.get(sku);
    const original = input.lines.find((line) => line.sku === sku);
    if (!product && !original) {
      return { ok: false, summary: `${sku} is no longer on the board.` };
    }
    lines.push({
      sku,
      name: product?.name ?? original!.name,
      qty,
      unitCents: product?.priceCents ?? original!.unitCents,
    });
  }
  const totalCents = lines.reduce((sum, line) => sum + line.qty * line.unitCents, 0);
  if (totalCents <= 0) {
    return { ok: false, summary: "The edited total must be more than zero." };
  }
  return { ok: true, lines, totalCents };
}

/* --------------------------------- pause --------------------------------- */

export const PAUSE_MIN_MINUTES = 5;
export const PAUSE_MAX_MINUTES = 7 * 24 * 60;

export type ShopPauseState = {
  paused: boolean;
  /** Owner-written, buyer-visible. Empty when open or no reason was given. */
  reason: string;
  pausedAt: string | null;
  /** Auto-resume time; null when open. Ordering reopens at/after this. */
  resumesAt: string | null;
  /** Ready-to-show buyer copy; empty when open. */
  buyerMessage: string;
};

export const OPEN_PAUSE_STATE: ShopPauseState = {
  paused: false,
  reason: "",
  pausedAt: null,
  resumesAt: null,
  buyerMessage: "",
};

export type PauseDecision =
  | { ok: true; reason: string; pausedAt: string; resumesAt: string; durationMinutes: number }
  | { ok: false; summary: string };

/**
 * Validate a pause request: exactly one of durationMinutes / until, bounded
 * 5 minutes..7 days so a forgotten pause cannot close the shop forever
 * (auto-resume is the safety net; the owner can always pause again).
 * Reason is optional but buyer-visible when given, so it is cleaned/capped.
 */
export function pauseDecision(input: {
  durationMinutes?: number;
  until?: string;
  reason?: string;
  now: Date;
}): PauseDecision {
  const hasDuration = input.durationMinutes != null;
  const hasUntil = typeof input.until === "string" && input.until.trim() !== "";
  if (hasDuration === hasUntil) {
    return { ok: false, summary: "Give exactly one of durationMinutes or until." };
  }
  let resumesAt: Date;
  if (hasDuration) {
    const minutes = input.durationMinutes as number;
    if (
      !Number.isSafeInteger(minutes) ||
      minutes < PAUSE_MIN_MINUTES ||
      minutes > PAUSE_MAX_MINUTES
    ) {
      return {
        ok: false,
        summary: `Pause length must be a whole number of minutes from ${PAUSE_MIN_MINUTES} to ${PAUSE_MAX_MINUTES} (7 days).`,
      };
    }
    resumesAt = new Date(input.now.getTime() + minutes * 60_000);
  } else {
    resumesAt = new Date(String(input.until));
    if (Number.isNaN(resumesAt.getTime())) {
      return { ok: false, summary: "until is not a valid date/time." };
    }
    const minutes = (resumesAt.getTime() - input.now.getTime()) / 60_000;
    if (minutes < PAUSE_MIN_MINUTES || minutes > PAUSE_MAX_MINUTES) {
      return {
        ok: false,
        summary: `until must be between ${PAUSE_MIN_MINUTES} minutes and 7 days from now.`,
      };
    }
  }
  return {
    ok: true,
    reason: cleanReason(input.reason, 140),
    pausedAt: input.now.toISOString(),
    resumesAt: resumesAt.toISOString(),
    durationMinutes: Math.round((resumesAt.getTime() - input.now.getTime()) / 60_000),
  };
}

export type PauseEvent = {
  kind: string;
  detail: string;
  createdAt?: string | Date | null;
};

/** Parse one stored pause event detail (JSON); null when it is not one. */
export function parsePauseEvent(
  event: PauseEvent,
): { paused: boolean; reason: string; pausedAt: string | null; resumesAt: string | null } | null {
  if (event.kind !== "shop_paused" && event.kind !== "shop_resumed") return null;
  let raw: unknown = null;
  try {
    raw = JSON.parse(event.detail);
  } catch {
    raw = null;
  }
  const row = (raw ?? {}) as Record<string, unknown>;
  const iso = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  return {
    paused: event.kind === "shop_paused",
    reason: cleanReason(row.reason, 140),
    pausedAt: iso(row.pausedAt),
    resumesAt: iso(row.resumesAt),
  };
}

/**
 * Derive current pause state from the latest pause/resume event (events are
 * newest-first, as queried). Auto-resume is lazy and exact: at/after
 * resumesAt the shop is open again on every read, with no cron required.
 * A malformed pause event (no resumesAt) fails OPEN — a corrupt audit row
 * must not close the shop indefinitely.
 */
export function pauseStateFromEvents(events: PauseEvent[], now: Date): ShopPauseState {
  for (const event of events) {
    const parsed = parsePauseEvent(event);
    if (!parsed) continue;
    if (!parsed.paused) return { ...OPEN_PAUSE_STATE };
    if (!parsed.resumesAt || now.getTime() >= Date.parse(parsed.resumesAt)) {
      return { ...OPEN_PAUSE_STATE };
    }
    return {
      paused: true,
      reason: parsed.reason,
      pausedAt: parsed.pausedAt,
      resumesAt: parsed.resumesAt,
      buyerMessage: pauseBuyerMessage(parsed.reason, parsed.resumesAt),
    };
  }
  return { ...OPEN_PAUSE_STATE };
}

export function pauseBuyerMessage(reason: string, resumesAt: string): string {
  const until = new Date(resumesAt);
  const when = Number.isNaN(until.getTime())
    ? ""
    : ` Ordering reopens at ${until.toISOString().slice(11, 16)} UTC.`;
  return reason
    ? `Ordering is paused: ${reason}.${when}`
    : `Ordering is paused for a short break.${when}`;
}

/* ------------------------------- allergens ------------------------------- */

/** Common owner wording mapped onto the EU-14 canonical names already in use. */
const ALLERGEN_ALIASES: Record<string, Allergen> = {
  milk: "dairy",
  eggs: "egg",
  peanut: "peanuts",
  soya: "soy",
  "tree nuts": "nuts",
  "tree nut": "nuts",
  nut: "nuts",
  "sulphur dioxide": "sulphites",
  sulfites: "sulphites",
  "cereals containing gluten": "gluten",
  wheat: "gluten",
  shellfish: "crustaceans",
};

export type AllergenDecision =
  | { ok: true; allergens: Allergen[]; changed: boolean }
  | { ok: false; summary: string; code: "needs_owner_confirmation" | "unknown_allergen" };

/**
 * Validate an owner allergen edit. Allergens are never guessed (gaps.ts
 * rule): the owner must pass an explicit array (empty = "none of the 14",
 * a valid explicit answer) AND confirmed: true, so a stray form submit
 * cannot silently clear allergen warnings. Only EU-14 names (plus the
 * aliases above) are accepted; anything else is refused by name rather
 * than stored as free text buyers/agents cannot match on.
 */
export function allergenEditDecision(input: {
  allergens: unknown;
  confirmed: unknown;
  current: string[];
}): AllergenDecision {
  if (input.confirmed !== true) {
    return {
      ok: false,
      code: "needs_owner_confirmation",
      summary: "Allergen changes need the owner's explicit confirmation. Nothing was changed.",
    };
  }
  if (!Array.isArray(input.allergens)) {
    return {
      ok: false,
      code: "needs_owner_confirmation",
      summary:
        "Pass the full allergen list explicitly (an empty list means none of the 14). Nothing was changed.",
    };
  }
  const picked = new Set<Allergen>();
  for (const raw of input.allergens) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return { ok: false, code: "unknown_allergen", summary: "Allergen names must be text." };
    }
    const key = raw.trim().toLowerCase();
    const canonical = (EU_ALLERGENS as readonly string[]).includes(key)
      ? (key as Allergen)
      : ALLERGEN_ALIASES[key];
    if (!canonical) {
      return {
        ok: false,
        code: "unknown_allergen",
        summary: `"${raw.trim()}" is not one of the EU 14 allergens (${EU_ALLERGENS.join(", ")}). Nothing was changed.`,
      };
    }
    picked.add(canonical);
  }
  const allergens = EU_ALLERGENS.filter((allergen) => picked.has(allergen));
  const current = [...input.current].map((a) => a.trim().toLowerCase()).sort();
  const changed = JSON.stringify([...allergens].sort()) !== JSON.stringify(current);
  return { ok: true, allergens, changed };
}

/* ---------------------------- needs_attention ---------------------------- */

export type AttentionCategory =
  "retry_capture" | "retry_refund" | "retry_release" | "manual_money" | "manual_stock" | "unknown";

export type AttentionRoute = {
  category: AttentionCategory;
  /** Safe deliberate retry exists (re-verification / stable request ids). */
  retryable: boolean;
  retryAction: "capture" | "approve_refund" | "approve_release" | null;
  /** Owner may clear it manually via resolveNeedsAttention. */
  resolvable: boolean;
  /** Statuses a manual resolve may move the order to (whitelist). */
  resolveTo: ("captured" | "tracked" | "blocked")[];
  guidance: string;
};

/**
 * Route a needs_attention reason (written by parkNeedsAttention callers in
 * owner.ts / orders-money.ts) to its deliberate exit:
 * - capture_* (missing credentials, unverifiable, PayPal order not approved):
 *   retry capture — it re-reads PayPal first and reuses the stable
 *   PayPal-Request-Id, so a retry cannot double-charge.
 * - refund_* / release_*: retry via owner approval (same stable ids).
 * - amount/currency/mode mismatches and missing capture ids are evidence
 *   conflicts: retrying the same call cannot fix them and money state is
 *   disputed, so they are manual-only. The one manual exit is returning a
 *   captured order to the pickup queue (refund abandoned by the owner) or,
 *   for a voided/declined capture, blocking the order.
 * - stock_shortfall_after_capture: money WAS taken; the owner resolves the
 *   shortfall offline and returns the order to the pickup queue.
 */
export function attentionRoute(reason: string): AttentionRoute {
  const r = (reason ?? "").trim();
  if (r === "stock_shortfall_after_capture") {
    return {
      category: "manual_stock",
      retryable: false,
      retryAction: null,
      resolvable: true,
      resolveTo: ["captured", "tracked"],
      guidance:
        "Payment was taken but stock could not cover the order. Sort the shortfall with the customer, then resolve it back to the pickup queue.",
    };
  }
  if (
    /^(capture|refund)_(amount|currency)_mismatch$/.test(r) ||
    /^(capture|refund|track|release)_mode_id_mismatch$/.test(r) ||
    r === "refund_missing_capture"
  ) {
    return {
      category: "manual_money",
      retryable: false,
      retryAction: null,
      resolvable: r === "refund_missing_capture",
      resolveTo: r === "refund_missing_capture" ? ["captured", "tracked"] : [],
      guidance:
        r === "refund_missing_capture"
          ? "There is no PayPal capture id to refund against. Refund the customer another way if needed, then resolve the order back to the pickup queue."
          : "The amounts or ids on this order disagree with PayPal. Do not retry blindly — reconcile against PayPal first (see docs/runbooks/incident-money.md).",
    };
  }
  if (/^capture_(voided|declined|failed)$/.test(r)) {
    return {
      category: "manual_money",
      retryable: false,
      retryAction: null,
      resolvable: true,
      resolveTo: ["blocked"],
      guidance:
        "PayPal voided/declined this capture, so no money was taken. Resolve it to blocked to close the order.",
    };
  }
  if (r.startsWith("capture_")) {
    return {
      category: "retry_capture",
      retryable: true,
      retryAction: "capture",
      resolvable: false,
      resolveTo: [],
      guidance:
        "Retry capture: it re-checks PayPal first and cannot charge twice. Reconnect sandbox keys first if they were disconnected.",
    };
  }
  if (r.startsWith("refund_")) {
    return {
      category: "retry_refund",
      retryable: true,
      retryAction: "approve_refund",
      resolvable: false,
      resolveTo: [],
      guidance:
        "Retry the refund from the approval card. The same PayPal request id is reused, so it cannot refund twice.",
    };
  }
  if (r.startsWith("release_")) {
    return {
      category: "retry_release",
      retryable: true,
      retryAction: "approve_release",
      resolvable: false,
      resolveTo: [],
      guidance:
        "Retry releasing this over-limit order. Reconnect sandbox keys first if they were disconnected.",
    };
  }
  return {
    category: "unknown",
    retryable: false,
    retryAction: null,
    resolvable: false,
    resolveTo: [],
    guidance: "Unrecognised attention reason. A human should look before anything retries.",
  };
}

export type ResolveDecision =
  { ok: true; toStatus: "captured" | "tracked" | "blocked" } | { ok: false; summary: string };

/**
 * Guard a manual resolve: whitelisted target for the reason (attentionRoute),
 * explicit owner confirmation, and a note for the audit trail. 'captured'
 * becomes 'tracked' when pickup tracking already exists.
 */
export function resolveDecision(input: {
  reason: string;
  toStatus: string;
  confirmed: unknown;
  note: unknown;
  hasTracker?: boolean;
}): ResolveDecision {
  const route = attentionRoute(input.reason);
  if (!route.resolvable) {
    return {
      ok: false,
      summary: `This order cannot be resolved manually (${input.reason || "unknown"}). ${route.guidance}`,
    };
  }
  if (input.confirmed !== true) {
    return { ok: false, summary: "Resolving needs the owner's explicit confirmation." };
  }
  if (!cleanReason(input.note)) {
    return { ok: false, summary: "Add a short note saying how this was sorted, for the record." };
  }
  const wanted = input.toStatus === "captured" && input.hasTracker ? "tracked" : input.toStatus;
  if (!(route.resolveTo as string[]).includes(wanted)) {
    return {
      ok: false,
      summary: `This order can only be resolved to ${route.resolveTo.join(" or ")}, not ${input.toStatus}.`,
    };
  }
  return { ok: true, toStatus: wanted as "captured" | "tracked" | "blocked" };
}

/* ---------------------------- partial refunds ---------------------------- */

export type RefundState = {
  orderId: string;
  status: string;
  /** Captured amount = frozen order total (capture verifies exact total). */
  capturedCents: number;
  refundedCents: number;
  remainingCents: number;
  /** Amount on the live proposal/pending refund, when one exists. */
  proposedAmountCents: number | null;
  currency: string;
};

export type PartialRefundDecision =
  | { ok: true; amountCents: number; remainingAfterCents: number; fullyRefunded: boolean }
  | { ok: false; summary: string };

/**
 * Validate a (partial) refund amount against captured − already refunded.
 * amountCents omitted = refund everything remaining (the legacy full
 * refund). Amounts are integer cents, > 0, never more than the remainder —
 * the same invariant as infra/money assertPartialRefund, as a decision the
 * service can surface instead of a throw.
 */
export function partialRefundDecision(input: {
  capturedCents: number;
  refundedCents: number;
  amountCents?: number;
}): PartialRefundDecision {
  const captured = input.capturedCents;
  const refunded = input.refundedCents;
  if (!Number.isSafeInteger(captured) || captured <= 0) {
    return { ok: false, summary: "This order has no captured amount to refund." };
  }
  if (!Number.isSafeInteger(refunded) || refunded < 0 || refunded > captured) {
    return {
      ok: false,
      summary:
        "Recorded refunds already exceed the captured amount. Reconcile before refunding more.",
    };
  }
  const remaining = captured - refunded;
  if (remaining === 0) {
    return { ok: false, summary: "This order is already fully refunded." };
  }
  const amount = input.amountCents ?? remaining;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return { ok: false, summary: "Refund amount must be a whole number of cents above zero." };
  }
  if (amount > remaining) {
    return {
      ok: false,
      summary: `Refund of ${amount} cents exceeds the ${remaining} cents still refundable (${captured} captured, ${refunded} already refunded).`,
    };
  }
  return {
    ok: true,
    amountCents: amount,
    remainingAfterCents: remaining - amount,
    fullyRefunded: amount === remaining,
  };
}

/**
 * Status after a COMPLETED refund of amountCents. The DB CHECK has no
 * 'partially_refunded', so a partial refund returns the order to the pickup
 * queue (captured/tracked) with refunded_cents carrying the progress; only
 * refunding the last cent lands in 'refunded'.
 */
export function refundStatusAfter(input: {
  capturedCents: number;
  refundedBeforeCents: number;
  amountCents: number;
  hasTracker?: boolean;
}): "refunded" | "captured" | "tracked" {
  if (input.refundedBeforeCents + input.amountCents >= input.capturedCents) return "refunded";
  return input.hasTracker ? "tracked" : "captured";
}

/**
 * Proposed-refund amount is carried in attention_reason while a proposal is
 * live (`refund_proposed:<cents>:<proposalId>`), because orders has no
 * proposed-amount column and refundShop (orders-money.ts) only flips the
 * status. The audit event (order_events kind 'refund_proposed') is the
 * durable record; this encoding is the fast, CAS-able pointer to it.
 */
export function encodeRefundProposal(amountCents: number, proposalId: string): string {
  return `refund_proposed:${amountCents}:${proposalId}`;
}

export function parseRefundProposal(
  attentionReason: string | null | undefined,
): { amountCents: number; proposalId: string } | null {
  const match = /^refund_(?:proposed|pending):(\d+):([A-Za-z0-9_-]+)$/.exec(
    (attentionReason ?? "").trim(),
  );
  if (!match) return null;
  const amountCents = Number(match[1]);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return null;
  return { amountCents, proposalId: match[2] };
}

export function encodeRefundPending(amountCents: number, proposalId: string): string {
  return `refund_pending:${amountCents}:${proposalId}`;
}
