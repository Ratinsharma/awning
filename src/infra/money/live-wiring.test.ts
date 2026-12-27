import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  captureEntries, insertOrderWithTrail, syncOrderMoneyTrail, transitionOrderWithTrail,
  type SqlLike,
} from "./persist.ts";
import { authorizeLive, encodePolicyReasons } from "./policy-live.ts";
import { BlockedDelivery, drainOutboxDb, enqueueOutboxRows } from "./outbox.ts";
import { ledgerInvariant, type LedgerEntry } from "./ledger.ts";
import { recordWaitlistAsk, eligibleWaiters, optOutWaitlist } from "../../app/waitlist.ts";
import {
  issueSession, revokeSession, upsertShopMember, verifySessionWithRevocation,
} from "../tenancy/session.ts";
import { DbApiKeyStore, generateApiKey, revokeApiKey } from "../tenancy/api-keys.ts";

/** Real embedded Postgres with the real migrations, as in preview. */
async function freshDb(): Promise<{ sql: SqlLike; close: () => Promise<void> }> {
  const pg = new PGlite();
  await pg.waitReady;
  const dir = new URL("../../../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  }
  const sql: SqlLike = {
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const result = await pg.query<T>(text, params as never[]);
      return result.rows;
    },
  };
  return { sql, close: () => pg.close() };
}

const ORDER = {
  id: "11111111-1111-4111-8111-111111111111", shopId: "linden",
  status: "awaiting_approval" as const, totalCents: 750, currency: "EUR",
  linesJson: JSON.stringify([{ sku: "TEA", name: "Tea", qty: 2, unitCents: 375 }]),
  notes: "", intentJson: "{}", cartSignature: "sig", paypalOrderId: "REPLAY-11111111",
  mode: "replay", blockedRule: null, agentName: "test",
  idempotencyKey: "key-1", idempotencyRequestHash: "hash-1",
  policyVersion: 2, policyReasonsJson: "[]",
};

test("place+capture+refund trail: atomic, exactly-once, balanced, replay-quarantined", async () => {
  const { sql, close } = await freshDb();
  try {
    await insertOrderWithTrail(sql, ORDER, {
      event: { actor: "agent", kind: "placed", toState: "awaiting_approval", idempotencyKey: "key-1" },
      outbox: { kind: "order.placed", payload: { orderId: ORDER.id, mode: "replay" } },
    });
    // Lost idempotency race: whole statement rolls back, no orphan trail.
    await assert.rejects(insertOrderWithTrail(sql, { ...ORDER, id: "22222222-2222-4222-8222-222222222222" }, {
      event: { actor: "agent", kind: "placed", toState: "awaiting_approval" },
      outbox: { kind: "order.placed", payload: { orderId: "dupe" } },
    }));
    const rows = await sql.query<{ n: number }>(
      `select count(*)::int as n from order_events where order_id = $1`, [ORDER.id]);
    assert.equal(rows[0].n, 1);

    const capture = () => transitionOrderWithTrail(sql, {
      shopId: "linden", orderId: ORDER.id,
      fromStates: ["awaiting_approval", "capture_pending", "needs_attention"],
      set: { status: "captured", paypalCaptureId: "REPLAY-CAP-11111111", attentionReason: null },
      trail: {
        ledger: captureEntries({ shopId: "linden", orderId: ORDER.id, amountCents: 750, currency: "EUR", captureId: "REPLAY-CAP-11111111", replay: true }),
        event: { actor: "system", kind: "captured", toState: "captured", dedupeKey: "REPLAY-CAP-11111111" },
        outbox: { kind: "order.captured", payload: { orderId: ORDER.id }, dedupeKey: "REPLAY-CAP-11111111" },
      },
    });
    assert.equal(await capture(), true);
    assert.equal(await capture(), false); // CAS lost: no second posting

    // Simulate owner.ts refund execution (other team), then sync twice.
    await sql.query(`update orders set status = 'refunded' where id = $1`, [ORDER.id]);
    await syncOrderMoneyTrail(sql, "linden", ORDER.id);
    const again = await syncOrderMoneyTrail(sql, "linden", ORDER.id);
    assert.equal(again.refundPosted, true);

    const ledger = await sql.query<Record<string, unknown>>(
      `select account, debit_cents, credit_cents, kind from ledger_entries where order_id = $1 order by kind, account`,
      [ORDER.id]);
    assert.equal(ledger.length, 4); // capture pair + refund pair, no dupes
    assert.deepEqual([...new Set(ledger.map((r) => r.kind))].sort(), ["capture_replay", "refund_replay"]);
    const entries = ledger.map((r) => ({
      id: "x", shopId: "linden", orderId: ORDER.id, account: r.account,
      debitCents: Number(r.debit_cents), creditCents: Number(r.credit_cents),
      currency: "EUR", kind: String(r.kind), at: "",
    })) as LedgerEntry[];
    assert.equal(ledgerInvariant(entries).ok, true);
    const order = await sql.query<{ refunded_cents: number; policy_version: number }>(
      `select refunded_cents, policy_version from orders where id = $1`, [ORDER.id]);
    assert.equal(Number(order[0].refunded_cents), 750);
    assert.equal(Number(order[0].policy_version), 2);
    const outbox = await sql.query<{ kind: string }>(
      `select kind from outbox order by kind`);
    assert.deepEqual(outbox.map((r) => r.kind), ["order.captured", "order.placed", "order.refunded"]);
  } finally { await close(); }
});

test("policy v2 adapter: machine+human reasons, legacy semantics preserved", () => {
  const rules = [
    { id: "max-qty", type: "max_qty" as const, max: 10 },
    { id: "no-discounts", type: "no_discounts" as const },
    { id: "notice", type: "min_notice_hours" as const, hours: 24, match: "cake" },
    { id: "rate", type: "max_per_minute" as const, max: 8 },
  ];
  const tea = { sku: "TEA", name: "Tea", qty: 1, unitCents: 300, allergens: [] as string[], leadHours: 0 };
  const base = { shopId: "linden", rules, products: [{ sku: "TEA", stock: 20, available: true }] };
  assert.equal(authorizeLive({ ...base, lines: [tea] }).ok, true);
  const discount = authorizeLive({ ...base, lines: [tea], notes: "staff 42 please" });
  assert.equal(discount.ok, false);
  assert.equal(discount.reasons[0].code, "no_discounts");
  assert.match(encodePolicyReasons(discount.reasons), /^policy_v2:no_discounts:/);
  const many = authorizeLive({ ...base, lines: [{ ...tea, qty: 11 }] });
  assert.equal(many.ruleId, "max-qty"); // legacy id preserved for owner-limit routing
  const cake = authorizeLive({ ...base, lines: [{ sku: "CAKE", name: "Cake", qty: 1, unitCents: 900, allergens: [], leadHours: 0 }] });
  assert.equal(cake.reasons.some((r) => r.code === "lead_time"), true);
  const nut = authorizeLive({ ...base, lines: [{ ...tea, allergens: ["nuts"] }], intent: { nutFree: true } });
  assert.equal(nut.ruleId, "intent-nut-free");
  const cap = authorizeLive({ ...base, lines: [tea], intent: { maxCents: 100 } });
  assert.equal(cap.ruleId, "intent-cap");
  const burst = authorizeLive({ ...base, lines: [tea], recentOrders: 8 });
  assert.equal(burst.ruleId, "rate");
});

test("waitlist persistence: dedupe, unique buyers, eligibility, opt-out, hash-only", async () => {
  const { sql, close } = await freshDb();
  try {
    const first = await recordWaitlistAsk(sql, {
      shopId: "linden", query: "gluten free brownie", contact: "Aoife@Example.ie", consent: true, channel: "web",
    });
    assert.equal(first.waitlisted, true);
    assert.equal(first.created, true);
    const again = await recordWaitlistAsk(sql, {
      shopId: "linden", query: "gf brownie", contact: "aoife@example.ie", consent: true, channel: "web",
    });
    assert.equal(again.created, false); // same normalised gap + contact
    assert.equal(again.gapKey, first.gapKey);
    const noConsent = await recordWaitlistAsk(sql, {
      shopId: "linden", query: "oat flat white", contact: "b@example.ie", consent: false,
    });
    assert.equal(noConsent.waitlisted, false);

    const gaps = await sql.query<{ unique_buyer_count: number; normalised_key: string }>(
      `select unique_buyer_count, normalised_key from demand_gaps where normalised_key = $1`, [first.gapKey]);
    assert.equal(gaps.length, 1);
    assert.equal(Number(gaps[0].unique_buyer_count), 1);
    const waiters = await eligibleWaiters(sql, "linden", first.gapKey);
    assert.equal(waiters.length, 1);
    const stored = await sql.query<Record<string, unknown>>(
      `select contact_hash, contact_encrypted, consent_status from waitlist_entries`);
    assert.match(String(stored[0].contact_hash), /^[0-9a-f]{64}$/);
    assert.equal(stored[0].contact_encrypted, null); // blocker: no envelope key
    assert.equal(await optOutWaitlist(sql, "linden", "aoife@example.ie"), 1);
    assert.equal((await eligibleWaiters(sql, "linden", first.gapKey)).length, 0);
  } finally { await close(); }
});

test("session revocation + membership re-check against DB", async () => {
  const { sql, close } = await freshDb();
  try {
    const secret = "test-session-secret-0123456789";
    await upsertShopMember(sql, "linden", "owner-1", "owner");
    const token = issueSession({ userId: "owner-1", shopId: "linden", role: "owner" }, secret);
    const ok = await verifySessionWithRevocation(sql, token, secret, { expectedShopId: "linden" });
    assert.equal(ok.ok, true);
    const wrongShop = await verifySessionWithRevocation(sql, token, secret, { expectedShopId: "other" });
    assert.deepEqual(wrongShop, { ok: false, reason: "wrong-shop" });
    // Demotion in DB wins over the token claim immediately.
    await upsertShopMember(sql, "linden", "owner-1", "staff");
    const demoted = await verifySessionWithRevocation(sql, token, secret);
    assert.equal(demoted.ok && demoted.role, "staff");
    if (ok.ok) await revokeSession(sql, ok.claims);
    assert.deepEqual(await verifySessionWithRevocation(sql, token, secret),
      { ok: false, reason: "revoked" });
    const stranger = issueSession({ userId: "nobody", shopId: "linden", role: "owner" }, secret);
    assert.deepEqual(await verifySessionWithRevocation(sql, stranger, secret),
      { ok: false, reason: "not-a-member" });
  } finally { await close(); }
});

test("scoped MCP api keys in DB: verify, scope, wrong shop, revoke, last-used", async () => {
  const { sql, close } = await freshDb();
  try {
    const store = new DbApiKeyStore(sql);
    const { plaintext, record } = generateApiKey({
      id: "key-1", shopId: "linden", name: "agent", scopes: ["browse", "quote"],
    });
    await store.put(record);
    const ok = await store.verify(plaintext, { shopId: "linden", requiredScope: "quote" });
    assert.equal(ok.ok, true);
    assert.equal(ok.ok && ok.record.lastUsedAt !== null, true);
    assert.deepEqual(await store.verify(plaintext, { shopId: "linden", requiredScope: "order" }),
      { ok: false, reason: "missing-scope" });
    assert.deepEqual(await store.verify(plaintext, { shopId: "other-shop" }),
      { ok: false, reason: "wrong-shop" });
    const stored = await store.findByPrefix(record.prefix);
    assert.ok(stored);
    await store.update(revokeApiKey(stored));
    assert.deepEqual(await store.verify(plaintext, { shopId: "linden" }),
      { ok: false, reason: "revoked" });
    assert.equal((await store.listForShop("linden")).length, 1);
  } finally { await close(); }
});

test("outbox DB drain: delivered, blocked parks without burning attempts, dead-letter", async () => {
  const { sql, close } = await freshDb();
  try {
    await enqueueOutboxRows(sql, [
      { id: "ob-1", shopId: "linden", kind: "order.placed", payload: { orderId: "o1" } },
      { id: "ob-2", shopId: "linden", kind: "waitlist.notify", payload: { waitlistId: "w1" } },
      { id: "ob-3", shopId: "linden", kind: "order.captured", payload: { orderId: "o1" } },
    ]);
    const result = await drainOutboxDb(sql, async (row) => {
      if (row.kind === "waitlist.notify") throw new BlockedDelivery("no channel credentials");
      if (row.id === "ob-3") throw new Error("boom");
    }, { maxAttempts: 1 });
    assert.deepEqual(result, { delivered: 1, retried: 0, dead: 1, blocked: 1 });
    const rows = await sql.query<{ id: string; status: string; attempts: number; last_error: string | null }>(
      `select id, status, attempts, last_error from outbox order by id`);
    assert.deepEqual(rows.map((r) => [r.id, r.status, Number(r.attempts)]), [
      ["ob-1", "delivered", 1], ["ob-2", "pending", 0], ["ob-3", "dead", 1],
    ]);
    assert.match(String(rows[1].last_error), /blocked: no channel/);
  } finally { await close(); }
});
