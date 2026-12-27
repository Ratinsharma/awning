import type { Sql } from "@/lib/db";

/**
 * Audit writes for owner actions (Phase 5 Team C).
 *
 * Order transitions go to order_events (migration 0004: actor/kind/
 * from_state/to_state/reason/idempotency_key) — previously defined but
 * unused by the app layer. Shop/product events (pause, allergen versions)
 * go to agent_events with a JSON detail, the same table logEvent uses, so
 * they ride along with existing snapshot/restore behaviour.
 *
 * Ids are time-prefixed so `order by id desc` is newest-first even when
 * several events land inside one timestamptz tick; created_at remains the
 * human-facing timestamp. Audit is best-effort relative to the state
 * change it describes only in ordering: callers write state first with a
 * CAS guard, then audit, so a lost audit row never invents a transition
 * that did not happen. (Wrapping both in one transaction needs a
 * transaction surface on Sql — same deferred note as order-shared.ts.)
 */

let seq = 0;

export function auditId(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36).padStart(4, "0")}_${crypto
    .randomUUID()
    .slice(0, 8)}`;
}

export async function auditOrderEvent(
  sql: Sql,
  input: {
    shop: string;
    orderId: string;
    actor?: string;
    kind: string;
    fromState?: string | null;
    toState?: string | null;
    reason?: string | null;
    idempotencyKey?: string | null;
  },
): Promise<void> {
  await sql`insert into order_events
    (id, shop_id, order_id, actor, kind, from_state, to_state, reason, idempotency_key)
    values (
      ${auditId("oe")}, ${input.shop}, ${input.orderId}, ${input.actor ?? "owner"},
      ${input.kind}, ${input.fromState ?? null}, ${input.toState ?? null},
      ${input.reason ?? null}, ${input.idempotencyKey ?? null}
    )`;
}

export async function auditShopEvent(
  sql: Sql,
  shop: string,
  kind: string,
  detail: Record<string, unknown>,
): Promise<void> {
  await sql`insert into agent_events (id, shop_id, agent_name, kind, detail)
    values (${auditId("ae")}, ${shop}, ${"owner"}, ${kind}, ${JSON.stringify(detail)})`;
}
