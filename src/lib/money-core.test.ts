import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  idempotencyDecision,
  idempotencyRequestHash,
  isValidIdempotencyKey,
  moneyPathDecision,
  parseMoneyToCents,
  paypalRequestIdFor,
  resolveIdempotencyKey,
  stockShortfalls,
  verifyCaptureDecision,
  verifyRefundDecision,
} from "./money-core.ts";

describe("idempotency key resolution", () => {
  it("accepts a client UUID and reports it as client-supplied", () => {
    const key = "3f6b2c1e-8a4d-4e5f-9a0b-1c2d3e4f5a6b";
    assert.equal(isValidIdempotencyKey(key), true);
    assert.deepEqual(resolveIdempotencyKey(key), { key, source: "client" });
  });

  it("generates a server key when the client supplies none (demo still works)", () => {
    const resolved = resolveIdempotencyKey(undefined, () => "generated-key-1");
    assert.deepEqual(resolved, { key: "generated-key-1", source: "server" });
    assert.equal(resolveIdempotencyKey("", () => "generated-key-2").source, "server");
    assert.equal(resolveIdempotencyKey(null, () => "generated-key-3").source, "server");
  });

  it("rejects a malformed client key instead of silently replacing it", () => {
    assert.throws(() => resolveIdempotencyKey("short"), /idempotency_key/);
    assert.throws(() => resolveIdempotencyKey("has spaces in it ok"), /idempotency_key/);
    assert.throws(() => resolveIdempotencyKey("x".repeat(129)), /idempotency_key/);
    assert.equal(isValidIdempotencyKey(42), false);
  });
});

describe("PayPal-Request-Id derivation", () => {
  const key = "3f6b2c1e-8a4d-4e5f-9a0b-1c2d3e4f5a6b";

  it("is stable for the same shop + key + operation across retries", () => {
    const first = paypalRequestIdFor("linden", key, "create_order");
    const retry = paypalRequestIdFor("linden", key, "create_order");
    assert.equal(first, retry);
    assert.match(first, /^[a-f0-9]{64}$/);
  });

  it("differs by operation, key and shop", () => {
    const create = paypalRequestIdFor("linden", key, "create_order");
    assert.notEqual(create, paypalRequestIdFor("linden", key, "capture_order"));
    assert.notEqual(create, paypalRequestIdFor("linden", key, "refund_capture"));
    assert.notEqual(create, paypalRequestIdFor("linden", "another-key-123", "create_order"));
    assert.notEqual(create, paypalRequestIdFor("other-shop", key, "create_order"));
  });

  it("is unambiguous when fields contain separator-like characters", () => {
    assert.notEqual(
      paypalRequestIdFor("a:b", "cdefghij", "create_order"),
      paypalRequestIdFor("a", "b:cdefghij", "create_order"),
    );
  });
});

describe("idempotency request fingerprint", () => {
  it("same key + same request returns the original; different request conflicts", () => {
    const hash = idempotencyRequestHash({ query: "a pot of tea", notes: "" });
    const same = idempotencyRequestHash({ query: "  A   pot of tea ", notes: "" });
    assert.equal(hash, same);
    assert.deepEqual(idempotencyDecision(null, hash), { action: "new" });
    assert.deepEqual(idempotencyDecision({ requestHash: hash }, hash), { action: "return_original" });
    const other = idempotencyRequestHash({ query: "two scones", notes: "" });
    assert.deepEqual(idempotencyDecision({ requestHash: hash }, other), { action: "conflict" });
  });

  it("legacy rows without a stored hash still dedupe on the key alone", () => {
    assert.deepEqual(idempotencyDecision({ requestHash: null }, "anything"), {
      action: "return_original",
    });
  });
});

describe("replay quarantine", () => {
  it("live order with credentials goes live", () => {
    assert.deepEqual(
      moneyPathDecision({
        orderMode: "live",
        hasCredentials: true,
        paypalOrderId: "5O190127TN364715T",
        operation: "capture",
      }),
      { action: "live" },
    );
  });

  it("live order with credentials disconnected parks in needs_attention, never replay", () => {
    for (const operation of ["capture", "refund", "track"] as const) {
      assert.deepEqual(
        moneyPathDecision({
          orderMode: "live",
          hasCredentials: false,
          paypalOrderId: "5O190127TN364715T",
          paypalCaptureId: "9XU12345AB678901C",
          operation,
        }),
        { action: "needs_attention", reason: `${operation}_missing_credentials` },
      );
    }
  });

  it("replay order stays replay even after credentials are connected", () => {
    assert.deepEqual(
      moneyPathDecision({
        orderMode: "replay",
        hasCredentials: true,
        paypalOrderId: "REPLAY-ABCD1234",
        paypalCaptureId: "REPLAY-CAP-ABCD1234",
        operation: "refund",
      }),
      { action: "replay" },
    );
    assert.deepEqual(
      moneyPathDecision({ orderMode: "replay", hasCredentials: false, operation: "capture" }),
      { action: "replay" },
    );
  });

  it("mode/id disagreement is corrupt data: needs_attention either way", () => {
    assert.equal(
      moneyPathDecision({
        orderMode: "live",
        hasCredentials: true,
        paypalOrderId: "REPLAY-ABCD1234",
        operation: "capture",
      }).action,
      "needs_attention",
    );
    assert.equal(
      moneyPathDecision({
        orderMode: "replay",
        hasCredentials: true,
        paypalCaptureId: "9XU12345AB678901C",
        operation: "refund",
      }).action,
      "needs_attention",
    );
  });
});

describe("capture verification", () => {
  const expected = { expectedTotalCents: 750, expectedCurrency: "EUR" };

  it("COMPLETED + exact amount + currency is the only captured path", () => {
    assert.deepEqual(
      verifyCaptureDecision({ captureStatus: "COMPLETED", amountValue: "7.50", amountCurrency: "EUR", ...expected }),
      { action: "captured" },
    );
    assert.deepEqual(
      verifyCaptureDecision({ captureStatus: "completed", amountValue: "7.5", amountCurrency: "eur", ...expected }),
      { action: "captured" },
    );
  });

  it("PENDING is pending, never captured", () => {
    assert.deepEqual(
      verifyCaptureDecision({ captureStatus: "PENDING", amountValue: "7.50", amountCurrency: "EUR", ...expected }),
      { action: "pending", reason: "capture_pending" },
    );
  });

  it("DECLINED / VOIDED / FAILED park in needs_attention", () => {
    for (const status of ["DECLINED", "VOIDED", "FAILED", "PARTIALLY_REFUNDED"]) {
      const decision = verifyCaptureDecision({
        captureStatus: status,
        amountValue: "7.50",
        amountCurrency: "EUR",
        ...expected,
      });
      assert.equal(decision.action, "needs_attention", status);
    }
  });

  it("amount or currency mismatch parks in needs_attention even when COMPLETED", () => {
    assert.deepEqual(
      verifyCaptureDecision({ captureStatus: "COMPLETED", amountValue: "7.51", amountCurrency: "EUR", ...expected }),
      { action: "needs_attention", reason: "capture_amount_mismatch" },
    );
    assert.deepEqual(
      verifyCaptureDecision({ captureStatus: "COMPLETED", amountValue: "7.50", amountCurrency: "USD", ...expected }),
      { action: "needs_attention", reason: "capture_currency_mismatch" },
    );
  });

  it("missing status or unparseable amount is unverifiable, not captured", () => {
    assert.equal(
      verifyCaptureDecision({ captureStatus: null, amountValue: "7.50", amountCurrency: "EUR", ...expected }).action,
      "needs_attention",
    );
    assert.equal(
      verifyCaptureDecision({ captureStatus: "COMPLETED", amountValue: undefined, amountCurrency: "EUR", ...expected })
        .action,
      "needs_attention",
    );
    assert.equal(
      verifyCaptureDecision({ captureStatus: "COMPLETED", amountValue: "7.505", amountCurrency: "EUR", ...expected })
        .action,
      "needs_attention",
    );
  });
});

describe("refund verification", () => {
  const expected = { expectedTotalCents: 750, expectedCurrency: "EUR" };

  it("COMPLETED + exact amount + currency is the only refunded path", () => {
    assert.deepEqual(
      verifyRefundDecision({ refundStatus: "COMPLETED", amountValue: "7.50", amountCurrency: "EUR", ...expected }),
      { action: "refunded" },
    );
  });

  it("PENDING is pending; CANCELLED/FAILED/mismatch park in needs_attention", () => {
    assert.deepEqual(
      verifyRefundDecision({ refundStatus: "PENDING", amountValue: "7.50", amountCurrency: "EUR", ...expected }),
      { action: "pending", reason: "refund_pending" },
    );
    for (const status of ["CANCELLED", "FAILED"]) {
      assert.equal(
        verifyRefundDecision({ refundStatus: status, amountValue: "7.50", amountCurrency: "EUR", ...expected }).action,
        "needs_attention",
        status,
      );
    }
    assert.deepEqual(
      verifyRefundDecision({ refundStatus: "COMPLETED", amountValue: "1.00", amountCurrency: "EUR", ...expected }),
      { action: "needs_attention", reason: "refund_amount_mismatch" },
    );
    assert.deepEqual(
      verifyRefundDecision({ refundStatus: "COMPLETED", amountValue: "7.50", amountCurrency: "GBP", ...expected }),
      { action: "needs_attention", reason: "refund_currency_mismatch" },
    );
    assert.equal(
      verifyRefundDecision({ refundStatus: undefined, amountValue: "7.50", amountCurrency: "EUR", ...expected }).action,
      "needs_attention",
    );
  });
});

describe("money parsing and stock guard", () => {
  it("parses PayPal amount strings to integer cents and rejects junk", () => {
    assert.equal(parseMoneyToCents("7.50"), 750);
    assert.equal(parseMoneyToCents("7.5"), 750);
    assert.equal(parseMoneyToCents("7"), 700);
    assert.equal(parseMoneyToCents("0.01"), 1);
    assert.equal(parseMoneyToCents("-7.50"), null);
    assert.equal(parseMoneyToCents("7.505"), null);
    assert.equal(parseMoneyToCents("€7.50"), null);
    assert.equal(parseMoneyToCents(7.5), null);
    assert.equal(parseMoneyToCents(null), null);
  });

  it("aggregates repeated SKUs before comparing with stock", () => {
    const stock = new Map([["TEA", 20], ["SCONE", 2]]);
    assert.deepEqual(stockShortfalls([{ sku: "TEA", qty: 20 }], stock), []);
    assert.deepEqual(
      stockShortfalls(
        [
          { sku: "SCONE", qty: 2 },
          { sku: "SCONE", qty: 1 },
          { sku: "TEA", qty: 21 },
          { sku: "MISSING", qty: 1 },
        ],
        stock,
      ),
      [
        { sku: "SCONE", requested: 3, available: 2 },
        { sku: "TEA", requested: 21, available: 20 },
        { sku: "MISSING", requested: 1, available: 0 },
      ],
    );
  });
});
