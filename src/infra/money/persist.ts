/**
 * DB persistence for ledger + order_events + outbox, wired into the live
 * place/capture/refund paths (src/app/orders-place.ts, orders-money.ts,
 * order-shared.ts; refund execution catch-up via syncOrderMoneyTrail).
 *
 * Transaction strategy: src/lib/db.ts exposes only a query surface (no
 * BEGIN/COMMIT handle, and that file is outside this team's ownership),
 * so every multi-row write here is ONE SQL statement built from CTEs.
 * A single statement is atomic in Postgres and PGLite: the order row /
 * status CAS, its ledger entries, its audit event and its outbox row
 * commit or roll back together — the same guarantee an explicit
 * transaction would give for these writes. External calls (PayPal)
 * never happen inside these statements; they happen before, and the
 * statement records the verified outcome.
 *
 * Exactly-once: ledger/event/outbox ids are deterministic
 * (order + kind + dedupe key + account) and inserts are
 * ON CONFLICT DO NOTHING, so retries, duplicate webhooks and the
 * syncOrderMoneyTrail catch-up can re-run safely without double-posting.
 *
 * Replay quarantine: replay (no PayPal credentials) captures/refunds post
 * balanced entries under kind `capture_replay` / `refund_replay`, never
 * `capture` / `refund`, so live-money reporting can exclude them by kind
 * and replay can never masquerade as settled money.
 *
 * Blockers (exact, not invented around):
 * - PayPal: no sandbox/live credentials in this environment, so the live
 *   capture/refund branches that feed this module are exercised only via
 *   the replay path + unit tests until AWNING PayPal keys are connected.
 * - Platform fee: no fee rate is configured anywhere in the product, so
 *   postPlatformFee is deliberately NOT called; inventing a rate would
 *   make the ledger lie. Wire it when a fee policy exists.
 */
import { createHash } from "node:crypto";
import { postCapture, postRefund, type LedgerEntry } from "./ledger.ts";
import type { OrderEvent } from "./events.ts";

/** Structural subset of src/lib/db.ts Sql (query form only, testable). */
export interface SqlLike {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export interface TrailEvent {
  actor: OrderEvent["actor"];
  kind: string;
  fromState?: string | null;
  toState?: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  /** Distinguishes repeatable events (e.g. needs_attention per reason). */
  dedupeKey?: string;
}

export interface TrailOutbox {
  kind: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
}

export interface OrderTrail {
  shopId: string;
  orderId: string;
  event?: TrailEvent | null;
  ledger?: LedgerEntry[];
  outbox?: TrailOutbox | null;
}

const hash8 = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);

export function ledgerEntryId(orderId: string, kind: string, dedupeKey: string, account: string): string {
  return `le_${orderId}_${kind}_${hash8(dedupeKey)}_${account}`;
}
export function orderEventId(orderId: string, kind: string, dedupeKey = ""): string {
  return dedupeKey ? `ev_${orderId}_${kind}_${hash8(dedupeKey)}` : `ev_${orderId}_${kind}`;
}
export function outboxRowId(orderId: string, kind: string, dedupeKey = ""): string {
  return dedupeKey ? `ob_${orderId}_${kind}_${hash8(dedupeKey)}` : `ob_${orderId}_${kind}`;
}

/** Capture posting with deterministic ids. dedupeKey = PayPal/replay capture id. */
export function captureEntries(input: {
  shopId: string; orderId: string; amountCents: number; currency: string;
  captureId: string; replay: boolean;
}): LedgerEntry[] {
  const kind = input.replay ? "capture_replay" : "capture";
  return postCapture(input.shopId, input.orderId, input.amountCents, input.currency).map((e) => ({
    ...e, kind, id: ledgerEntryId(input.orderId, kind, input.captureId, e.account),
  }));
}

/** Refund posting with deterministic ids. dedupeKey = PayPal/replay refund id. */
export function refundEntries(input: {
  shopId: string; orderId: string; amountCents: number; currency: string;
  refundId: string; replay: boolean;
}): LedgerEntry[] {
  const kind = input.replay ? "refund_replay" : "refund";
  return postRefund(input.shopId, input.orderId, input.amountCents, input.currency).map((e) => ({
    ...e, kind, id: ledgerEntryId(input.orderId, kind, input.refundId, e.account),
  }));
}

/**
 * Build the CTE fragments that insert event/ledger/outbox rows gated on a
 * preceding CTE named `gate` returning the order id. Params are appended
 * to `params`; placeholders are $n in append order. Internal only: all
 * values are bound parameters, never interpolated.
 */
function trailCtes(trail: OrderTrail, params: unknown[], gate = "gate"): string[] {
  const ctes: string[] = [];
  const p = (value: unknown) => `$${params.push(value)}`;
  if (trail.ledger && trail.ledger.length > 0) {
    const values = trail.ledger.map((e) =>
      `(${p(e.id)}, ${p(e.shopId)}, ${p(e.orderId)}, ${p(e.account)}, ${p(e.debitCents)}::bigint, ${p(e.creditCents)}::bigint, ${p(e.currency)}, ${p(e.kind)})`,
    ).join(", ");
    ctes.push(
      `led as (insert into ledger_entries (id, shop_id, order_id, account, debit_cents, credit_cents, currency, kind) ` +
      `select v.* from (values ${values}) as v(id, shop_id, order_id, account, debit_cents, credit_cents, currency, kind) ` +
      `where exists (select 1 from ${gate}) on conflict (id) do nothing returning id)`,
    );
  }
  if (trail.event) {
    const e = trail.event;
    ctes.push(
      `ev as (insert into order_events (id, shop_id, order_id, actor, kind, from_state, to_state, reason, idempotency_key) ` +
      `select ${p(orderEventId(trail.orderId, e.kind, e.dedupeKey))}, ${p(trail.shopId)}, ${p(trail.orderId)}, ${p(e.actor)}, ` +
      `${p(e.kind)}, ${p(e.fromState ?? null)}, ${p(e.toState ?? null)}, ${p(e.reason ?? null)}, ${p(e.idempotencyKey ?? null)} ` +
      `from ${gate} on conflict (id) do nothing returning id)`,
    );
  }
  if (trail.outbox) {
    const o = trail.outbox;
    ctes.push(
      `ob as (insert into outbox (id, shop_id, kind, payload) ` +
      `select ${p(outboxRowId(trail.orderId, o.kind, o.dedupeKey))}, ${p(trail.shopId)}, ${p(o.kind)}, ${p(JSON.stringify(o.payload))}::jsonb ` +
      `from ${gate} on conflict (id) do nothing returning id)`,
    );
  }
  return ctes;
}

/**
 * Record event+ledger+outbox for an order that already exists, as one
 * atomic statement. Idempotent via deterministic ids.
 */
export async function recordTrail(sql: SqlLike, trail: OrderTrail): Promise<void> {
  const params: unknown[] = [];
  const gate = `gate as (select ${`$${params.push(trail.orderId)}`}::text as id)`;
  const ctes = [gate, ...trailCtes(trail, params)];
  if (ctes.length === 1) return;
  await sql.query(`with ${ctes.join(", ")} select id from gate`, params);
}

export interface PlaceOrderRow {
  id: string;
  shopId: string;
  status: "awaiting_approval" | "blocked" | "owner_review";
  totalCents: number;
  currency: string;
  linesJson: string;
  notes: string;
  intentJson: string | null;
  cartSignature: string | null;
  paypalOrderId: string | null;
  mode: string;
  blockedRule: string | null;
  agentName: string;
  idempotencyKey: string;
  idempotencyRequestHash: string;
  policyVersion: number | null;
  policyReasonsJson: string | null;
}

/**
 * Insert a placed/blocked/owner-review order + its event + outbox row in
 * one atomic statement. A UNIQUE(shop_id, idempotency_key) race aborts the
 * whole statement, so no orphan trail rows survive a lost race; callers
 * then return the original order (insertOrDuplicate in orders-place.ts).
 */
export async function insertOrderWithTrail(
  sql: SqlLike,
  row: PlaceOrderRow,
  trail: Omit<OrderTrail, "shopId" | "orderId">,
): Promise<void> {
  const params: unknown[] = [];
  const p = (value: unknown) => `$${params.push(value)}`;
  const gate =
    `gate as (insert into orders (id, shop_id, status, total_cents, currency, lines_json, notes, intent_json, ` +
    `cart_signature, paypal_order_id, mode, blocked_rule, agent_name, idempotency_key, idempotency_request_hash, ` +
    `policy_version, policy_reasons_json) values (${p(row.id)}, ${p(row.shopId)}, ${p(row.status)}, ${p(row.totalCents)}, ` +
    `${p(row.currency)}, ${p(row.linesJson)}::jsonb, ${p(row.notes)}, ${p(row.intentJson)}::jsonb, ${p(row.cartSignature)}, ` +
    `${p(row.paypalOrderId)}, ${p(row.mode)}, ${p(row.blockedRule)}, ${p(row.agentName)}, ${p(row.idempotencyKey)}, ` +
    `${p(row.idempotencyRequestHash)}, ${p(row.policyVersion)}, ${p(row.policyReasonsJson)}::jsonb) returning id)`;
  const ctes = [gate, ...trailCtes({ ...trail, shopId: row.shopId, orderId: row.id }, params)];
  await sql.query(`with ${ctes.join(", ")} select id from gate`, params);
}

export interface OrderTransitionSet {
  status: string;
  attentionReason?: string | null;
  paypalCaptureId?: string | null;
  paypalRefundId?: string | null;
  cartSignature?: string;
  trackingNumber?: string;
  trackerId?: string;
  refundedCents?: number;
}

const SET_COLUMNS: Record<keyof OrderTransitionSet, string> = {
  status: "status",
  attentionReason: "attention_reason",
  paypalCaptureId: "paypal_capture_id",
  paypalRefundId: "paypal_refund_id",
  cartSignature: "cart_signature",
  trackingNumber: "tracking_number",
  trackerId: "tracker_id",
  refundedCents: "refunded_cents",
};

/**
 * CAS status transition + ledger + event + outbox in one atomic statement.
 * Returns false when the CAS lost (order not in `fromStates`): in that
 * case the gate CTE is empty and no trail rows are written either.
 * Column names come from the SET_COLUMNS whitelist; values are bound.
 */
export async function transitionOrderWithTrail(
  sql: SqlLike,
  input: {
    shopId: string;
    orderId: string;
    fromStates: readonly string[];
    set: OrderTransitionSet;
    coalesceCaptureId?: boolean;
    coalesceRefundId?: boolean;
    trail?: Omit<OrderTrail, "shopId" | "orderId">;
  },
): Promise<boolean> {
  const params: unknown[] = [];
  const p = (value: unknown) => `$${params.push(value)}`;
  const assignments = (Object.keys(input.set) as (keyof OrderTransitionSet)[])
    .filter((key) => input.set[key] !== undefined)
    .map((key) => {
      const column = SET_COLUMNS[key];
      const placeholder = p(input.set[key]);
      if (key === "paypalCaptureId" && input.coalesceCaptureId) return `${column} = coalesce(${placeholder}, ${column})`;
      if (key === "paypalRefundId" && input.coalesceRefundId) return `${column} = coalesce(${placeholder}, ${column})`;
      return `${column} = ${placeholder}`;
    });
  const fromList = input.fromStates.map((s) => p(s)).join(", ");
  const gate =
    `gate as (update orders set ${assignments.join(", ")} ` +
    `where id = ${p(input.orderId)} and shop_id = ${p(input.shopId)} and status in (${fromList}) returning id)`;
  const ctes = [gate, ...trailCtes({ ...(input.trail ?? {}), shopId: input.shopId, orderId: input.orderId }, params)];
  const rows = await sql.query<{ id: string }>(`with ${ctes.join(", ")} select id from gate`, params);
  return rows.length > 0;
}

const CAPTURED_STATES = new Set([
  "captured", "tracked", "refund_proposed", "refund_pending", "refunded", "partially_refunded",
]);

/**
 * Idempotent catch-up: ensure the ledger/event/outbox trail exists for an
 * order's current money state. Primary wiring posts capture in the same
 * statement as the status CAS (orders-money.ts). Refund *execution* lives
 * in src/app/owner.ts, which is outside this team's ownership, so the
 * server-function layer (awning.functions.ts approveOwnerStep /
 * capturePayment / refundPayment) calls this after the owner action; the
 * deterministic ids make it a no-op when the trail already exists.
 * Integration note: when owner.ts is next touched, replace this catch-up
 * with transitionOrderWithTrail inside executeRefund for same-statement
 * atomicity on the refund leg too.
 *
 * Safety: a capture posting is only ensured for states that prove a
 * verified capture. needs_attention with a capture id may be an
 * *unverified* capture, so it never posts here.
 */
export async function syncOrderMoneyTrail(
  sql: SqlLike,
  shopId: string,
  orderId: string,
): Promise<{ capturePosted: boolean; refundPosted: boolean; status: string | null }> {
  const rows = await sql.query<Record<string, unknown>>(
    `select id, status, total_cents, currency, mode, paypal_capture_id, paypal_refund_id, refunded_cents, agent_name
     from orders where id = $1 and shop_id = $2`,
    [orderId, shopId],
  );
  const order = rows[0];
  if (!order) return { capturePosted: false, refundPosted: false, status: null };
  const status = String(order.status);
  const replay = order.mode !== "live";
  const totalCents = Number(order.total_cents);
  const currency = String(order.currency);
  let capturePosted = false;
  let refundPosted = false;

  if (CAPTURED_STATES.has(status)) {
    const captureId = order.paypal_capture_id
      ? String(order.paypal_capture_id)
      : `REPLAY-CAP-${orderId.slice(0, 8).toUpperCase()}`;
    await recordTrail(sql, {
      shopId, orderId,
      ledger: captureEntries({ shopId, orderId, amountCents: totalCents, currency, captureId, replay }),
      event: { actor: "system", kind: "captured", toState: "captured", reason: captureId, dedupeKey: captureId },
      outbox: { kind: "order.captured", payload: { orderId, captureId, totalCents, currency, mode: replay ? "replay" : "live" }, dedupeKey: captureId },
    });
    capturePosted = true;
  }
  if (status === "refunded" || status === "partially_refunded") {
    const refundId = order.paypal_refund_id
      ? String(order.paypal_refund_id)
      : `REPLAY-REF-${orderId.slice(0, 8).toUpperCase()}`;
    // Full-refund only today (owner.ts refunds the full total); partial
    // amounts must come from the provider verdict, never be assumed here.
    const refundCents = status === "refunded" ? totalCents : Number(order.refunded_cents ?? 0);
    if (refundCents > 0) {
      await transitionOrderWithTrail(sql, {
        shopId, orderId,
        fromStates: [status],
        set: { status, refundedCents: refundCents },
        trail: {
          ledger: refundEntries({ shopId, orderId, amountCents: refundCents, currency, refundId, replay }),
          event: { actor: "owner", kind: "refunded", toState: status, reason: refundId, dedupeKey: refundId },
          outbox: { kind: "order.refunded", payload: { orderId, refundId, refundCents, currency, mode: replay ? "replay" : "live" }, dedupeKey: refundId },
        },
      });
      refundPosted = true;
    }
  }
  if (status === "awaiting_approval") {
    await recordTrail(sql, {
      shopId, orderId,
      event: { actor: "system", kind: "awaiting_approval", toState: "awaiting_approval" },
    });
  }
  return { capturePosted, refundPosted, status };
}
