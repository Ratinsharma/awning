import test from "node:test"; import assert from "node:assert/strict";
import { log } from "./log.ts";
import { liveness, readiness } from "./health.ts";
import { DemandLoop } from "./waitlist.ts";
import { FakeNotifier } from "../infra/channels/notify.ts";
test("log + health",async()=>{ log("info","order_placed",{orderId:"o1",token:"x"});
  assert.equal(liveness().ok,true);
  assert.equal((await readiness({},async()=>{})).ok,true);
  assert.equal((await readiness({NODE_ENV:"production"},async()=>{throw new Error("down")})).ok,false);});
test("demand loop closes: ask -> cluster -> notify -> convert",async()=>{
  const d=new DemandLoop(); const now=new Date();
  d.ask("a","gf brownie","a@x.ie",now); d.ask("b","gluten free brownie","b@x.ie",now); d.ask("c","oat flat white",undefined,now);
  assert.equal(d.inbox()[0].uniqueBuyers,2);
  const n=new FakeNotifier();
  const sent=await d.notifyOnAdd(d.inbox()[0].key,"Gluten-free brownie","https://x/order",n,now);
  assert.equal(sent,2); assert.equal(n.sent.length,2);
  assert.equal(await d.notifyOnAdd(d.inbox()[0].key,"Gluten-free brownie","https://x",n,now),0);
  assert.equal(d.convert("w_1","o99"),"o99");});
import {
  APPROVAL_TTL_MS,
  approvalExpiry,
  declineDecision,
  applyLineEdits,
  cleanReason,
  pauseDecision,
  pauseStateFromEvents,
  allergenEditDecision,
  attentionRoute,
  resolveDecision,
  partialRefundDecision,
  refundStatusAfter,
  encodeRefundProposal,
  parseRefundProposal,
  encodeRefundPending,
} from "./owner-core.ts";

const NOW = new Date("2026-12-27T12:00:00Z");

test("approval expiry: only owner_review, TTL boundary, bad date stays pending", () => {
  const created = new Date(NOW.getTime() - APPROVAL_TTL_MS + 1000).toISOString();
  assert.equal(
    approvalExpiry({ status: "owner_review", createdAt: created, now: NOW }).action,
    "pending",
  );
  const stale = new Date(NOW.getTime() - APPROVAL_TTL_MS).toISOString();
  assert.equal(
    approvalExpiry({ status: "owner_review", createdAt: stale, now: NOW }).action,
    "expired",
  );
  assert.equal(
    approvalExpiry({ status: "refund_proposed", createdAt: stale, now: NOW }).action,
    "not_waiting",
  );
  assert.equal(
    approvalExpiry({ status: "owner_review", createdAt: "junk", now: NOW }).action,
    "pending",
  );
  assert.equal(
    approvalExpiry({ status: "owner_review", createdAt: NOW, now: NOW, ttlMs: 0 }).action,
    "expired",
  );
});

test("decline transitions by status", () => {
  assert.deepEqual(declineDecision({ status: "owner_review" }), {
    ok: true,
    toStatus: "blocked",
    blockedRule: "owner_declined",
  });
  assert.deepEqual(declineDecision({ status: "refund_proposed" }), {
    ok: true,
    toStatus: "captured",
    blockedRule: null,
  });
  assert.deepEqual(declineDecision({ status: "refund_proposed", hasTracker: true }), {
    ok: true,
    toStatus: "tracked",
    blockedRule: null,
  });
  for (const status of [
    "refund_pending",
    "capture_pending",
    "needs_attention",
    "captured",
    "blocked",
  ]) {
    assert.equal(declineDecision({ status }).ok, false, status);
  }
  assert.equal(cleanReason("  too\nbig  "), "too big");
  assert.equal(cleanReason(42), "");
});

test("edit lines: reprice from catalog, remove, add, guards", () => {
  const lines = [{ sku: "TEA", name: "Tea", qty: 12, unitCents: 300 }];
  const catalog = [
    { sku: "TEA", name: "Pot of tea", priceCents: 350 },
    { sku: "SCONE", name: "Scone", priceCents: 400 },
  ];
  const edited = applyLineEdits({
    lines,
    edits: [
      { sku: "TEA", qty: 6 },
      { sku: "SCONE", qty: 2 },
    ],
    catalog,
  });
  assert.deepEqual(edited, {
    ok: true,
    totalCents: 6 * 350 + 2 * 400,
    lines: [
      { sku: "TEA", name: "Pot of tea", qty: 6, unitCents: 350 },
      { sku: "SCONE", name: "Scone", qty: 2, unitCents: 400 },
    ],
  });
  assert.equal(applyLineEdits({ lines, edits: [{ sku: "TEA", qty: 0 }], catalog }).ok, false);
  assert.equal(applyLineEdits({ lines, edits: [{ sku: "NOPE", qty: 1 }], catalog }).ok, false);
  assert.equal(applyLineEdits({ lines, edits: [{ sku: "TEA", qty: 1.5 }], catalog }).ok, false);
  assert.equal(applyLineEdits({ lines, edits: [{ sku: "TEA", qty: 100 }], catalog }).ok, false);
  assert.equal(
    applyLineEdits({
      lines,
      edits: [
        { sku: "TEA", qty: 1 },
        { sku: "TEA", qty: 2 },
      ],
      catalog,
    }).ok,
    false,
  );
  assert.equal(applyLineEdits({ lines, edits: [], catalog }).ok, false);
});

test("pause decision + auto-resume derivation", () => {
  const ok = pauseDecision({ durationMinutes: 60, reason: " oven  down ", now: NOW });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.reason, "oven down");
    assert.equal(ok.resumesAt, "2026-12-27T13:00:00.000Z");
  }
  assert.equal(pauseDecision({ durationMinutes: 4, now: NOW }).ok, false);
  assert.equal(pauseDecision({ durationMinutes: 10081, now: NOW }).ok, false);
  assert.equal(
    pauseDecision({ durationMinutes: 60, until: "2026-12-27T13:00:00Z", now: NOW }).ok,
    false,
  );
  assert.equal(pauseDecision({ now: NOW }).ok, false);
  assert.equal(pauseDecision({ until: "2026-12-27T11:00:00Z", now: NOW }).ok, false);
  const paused = [
    {
      kind: "shop_paused",
      detail: JSON.stringify({
        reason: "oven down",
        pausedAt: NOW.toISOString(),
        resumesAt: "2026-12-27T13:00:00.000Z",
      }),
    },
  ];
  const state = pauseStateFromEvents(paused, NOW);
  assert.equal(state.paused, true);
  assert.match(state.buyerMessage, /oven down/);
  assert.match(state.buyerMessage, /13:00 UTC/);
  assert.equal(pauseStateFromEvents(paused, new Date("2026-12-27T13:00:00Z")).paused, false);
  assert.equal(
    pauseStateFromEvents([{ kind: "shop_resumed", detail: "{}" }, ...paused], NOW).paused,
    false,
  );
  assert.equal(pauseStateFromEvents([{ kind: "shop_paused", detail: "junk" }], NOW).paused, false);
  assert.equal(pauseStateFromEvents([], NOW).paused, false);
});

test("allergen edit: confirmed, EU-14 only, aliases, canonical order, no-op", () => {
  const ok = allergenEditDecision({
    allergens: ["nuts", "milk", "gluten", "nuts"],
    confirmed: true,
    current: ["gluten"],
  });
  assert.deepEqual(ok, { ok: true, allergens: ["gluten", "dairy", "nuts"], changed: true });
  const none = allergenEditDecision({ allergens: [], confirmed: true, current: [] });
  assert.deepEqual(none, { ok: true, allergens: [], changed: false });
  const unconfirmed = allergenEditDecision({ allergens: [], confirmed: false, current: ["egg"] });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.code, "needs_owner_confirmation");
  assert.equal(
    allergenEditDecision({ allergens: undefined, confirmed: true, current: [] }).ok,
    false,
  );
  const unknown = allergenEditDecision({ allergens: ["kryptonite"], confirmed: true, current: [] });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.code, "unknown_allergen");
    assert.match(unknown.summary, /kryptonite/);
  }
});

test("attention routing + resolve guards", () => {
  assert.equal(attentionRoute("capture_missing_credentials").retryAction, "capture");
  assert.equal(attentionRoute("capture_unverifiable").retryable, true);
  assert.equal(attentionRoute("refund_missing_credentials").retryAction, "approve_refund");
  assert.equal(attentionRoute("release_missing_credentials").retryAction, "approve_release");
  for (const reason of [
    "capture_amount_mismatch",
    "refund_currency_mismatch",
    "capture_mode_id_mismatch",
  ]) {
    const route = attentionRoute(reason);
    assert.equal(route.retryable, false, reason);
    assert.equal(route.resolvable, false, reason);
  }
  assert.deepEqual(attentionRoute("stock_shortfall_after_capture").resolveTo, [
    "captured",
    "tracked",
  ]);
  assert.deepEqual(attentionRoute("capture_voided").resolveTo, ["blocked"]);
  assert.equal(attentionRoute("refund_missing_capture").resolvable, true);
  assert.equal(attentionRoute("mystery").category, "unknown");
  assert.deepEqual(
    resolveDecision({
      reason: "stock_shortfall_after_capture",
      toStatus: "captured",
      confirmed: true,
      note: "baked more",
      hasTracker: true,
    }),
    { ok: true, toStatus: "tracked" },
  );
  assert.equal(
    resolveDecision({
      reason: "stock_shortfall_after_capture",
      toStatus: "blocked",
      confirmed: true,
      note: "x",
    }).ok,
    false,
  );
  assert.equal(
    resolveDecision({ reason: "capture_voided", toStatus: "blocked", confirmed: false, note: "x" })
      .ok,
    false,
  );
  assert.equal(
    resolveDecision({ reason: "capture_voided", toStatus: "blocked", confirmed: true, note: "  " })
      .ok,
    false,
  );
  assert.equal(
    resolveDecision({
      reason: "capture_amount_mismatch",
      toStatus: "captured",
      confirmed: true,
      note: "x",
    }).ok,
    false,
  );
});

test("partial refunds: validation vs captured-refunded, state, proposal encoding", () => {
  assert.deepEqual(
    partialRefundDecision({ capturedCents: 1000, refundedCents: 250, amountCents: 300 }),
    { ok: true, amountCents: 300, remainingAfterCents: 450, fullyRefunded: false },
  );
  assert.deepEqual(partialRefundDecision({ capturedCents: 1000, refundedCents: 250 }), {
    ok: true,
    amountCents: 750,
    remainingAfterCents: 0,
    fullyRefunded: true,
  });
  assert.equal(
    partialRefundDecision({ capturedCents: 1000, refundedCents: 250, amountCents: 751 }).ok,
    false,
  );
  assert.equal(partialRefundDecision({ capturedCents: 1000, refundedCents: 1000 }).ok, false);
  assert.equal(
    partialRefundDecision({ capturedCents: 1000, refundedCents: 0, amountCents: 0 }).ok,
    false,
  );
  assert.equal(
    partialRefundDecision({ capturedCents: 1000, refundedCents: 0, amountCents: 10.5 }).ok,
    false,
  );
  assert.equal(
    partialRefundDecision({ capturedCents: 1000, refundedCents: 1200, amountCents: 1 }).ok,
    false,
  );
  assert.equal(
    refundStatusAfter({ capturedCents: 1000, refundedBeforeCents: 250, amountCents: 300 }),
    "captured",
  );
  assert.equal(
    refundStatusAfter({
      capturedCents: 1000,
      refundedBeforeCents: 250,
      amountCents: 300,
      hasTracker: true,
    }),
    "tracked",
  );
  assert.equal(
    refundStatusAfter({ capturedCents: 1000, refundedBeforeCents: 250, amountCents: 750 }),
    "refunded",
  );
  assert.deepEqual(parseRefundProposal(encodeRefundProposal(300, "rp_1")), {
    amountCents: 300,
    proposalId: "rp_1",
  });
  assert.deepEqual(parseRefundProposal(encodeRefundPending(300, "rp_1")), {
    amountCents: 300,
    proposalId: "rp_1",
  });
  assert.equal(parseRefundProposal("refund_missing_credentials"), null);
  assert.equal(parseRefundProposal(null), null);
});
