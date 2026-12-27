import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import {
  addMoney,
  cmpMoney,
  currency,
  formatMoney,
  money,
  mulQty,
  subMoney,
  sumMoney,
} from "../domain/money.ts";
import { buildQuote } from "../domain/quote.ts";
import { orderEvent } from "../infra/money/events.ts";
import {
  assertPartialRefund,
  balances,
  ledgerInvariant,
  postCapture,
  postChargeback,
  postPlatformFee,
  postRefund,
} from "../infra/money/ledger.ts";
import { backoffMs, drainOutbox, enqueue, newStore } from "../infra/money/outbox.ts";
import { signQuote, verifyQuote } from "../infra/money/quote-signing.ts";
import { reconcile } from "../infra/money/reconciliation.ts";
import { aesGcmBox, secretBoxFromEnv } from "../infra/money/secrets.ts";
import { hmacVerifier, WebhookProcessor } from "../infra/money/webhook.ts";
import {
  aggregateStockLines,
  idempotencyRequestHash,
  parseMoneyToCents,
  resolveIdempotencyKey,
  verifyCaptureDecision,
} from "./money-core.ts";
import { euros } from "./money.ts";
import { totalsMatch } from "./paypal-id.ts";
import {
  applySecurityHeaders,
  contentSecurityPolicy,
  corsDecision,
  missingSecurityHeaders,
  parseOriginAllowlist,
  securityHeaders,
} from "./security-headers.ts";
import { signBody, verifyBody } from "./sign.ts";

/**
 * Phase 5 hardening tests: fills the uncovered branches found by the
 * 2026-12-27 money-module coverage assessment (docs/hardening-phase5.md)
 * and pins the new security-headers module. Existing suites already
 * cover money-core decisions, ledger invariant property, outbox DLQ,
 * webhook dedupe/parking, reconciliation diff kinds and quote signing
 * happy paths — this file does not duplicate those.
 */

describe("domain money: uncovered branches", () => {
  it("sub/cmp/format and empty sum", () => {
    assert.equal(subMoney(money(750), money(250)).cents, 500);
    assert.throws(() => subMoney(money(1, "EUR"), money(1, "GBP")), /EUR vs GBP/);
    assert.ok(cmpMoney(money(100), money(200)) < 0);
    assert.equal(cmpMoney(money(200), money(200)), 0);
    assert.throws(() => cmpMoney(money(1, "EUR"), money(1, "USD")));
    assert.match(formatMoney(money(750)), /7\.50/);
    assert.deepEqual(sumMoney([], "GBP"), money(0, "GBP"));
    assert.equal(euros(0), formatMoney(money(0)));
  });

  it("rejects bad currency codes and bad quantities", () => {
    for (const bad of ["eur", "EU", "EURO", "E1R", ""])
      assert.throws(() => currency(bad), /ISO 4217/);
    assert.equal(mulQty(money(450), 0).cents, 0);
    assert.throws(() => mulQty(money(450), -1), /qty/);
    assert.throws(() => mulQty(money(450), 1.5), /qty/);
    assert.throws(() => addMoney(money(1), money(2, "GBP")));
  });

  it("KNOWN GAP (pinned, not endorsed): negative and unsafe-integer cents are accepted", () => {
    // cents() only checks Number.isInteger. Negative money is needed
    // internally by subMoney, but a negative *price* reaching money()
    // is not rejected here — callers (catalog/quote) must guard it.
    // 2**53 is an integer but not a safe integer: arithmetic on it
    // silently loses cents. parseMoneyToCents already rejects unsafe
    // values; domain cents() does not. Fix belongs to domain owners.
    assert.equal(money(-500).cents, -500);
    assert.equal(money(2 ** 53).cents, 2 ** 53);
  });
});

describe("money-core: remaining edges", () => {
  it("aggregateStockLines preserves first-seen SKU order", () => {
    assert.deepEqual(
      aggregateStockLines([
        { sku: "B", qty: 1 },
        { sku: "A", qty: 2 },
        { sku: "B", qty: 3 },
      ]),
      [
        { sku: "B", qty: 4 },
        { sku: "A", qty: 2 },
      ],
    );
    assert.deepEqual(aggregateStockLines([]), []);
  });

  it("request hash separates notes and useAlternatives, not just query", () => {
    const base = idempotencyRequestHash({ query: "tea" });
    assert.notEqual(base, idempotencyRequestHash({ query: "tea", notes: "no sugar" }));
    assert.notEqual(base, idempotencyRequestHash({ query: "tea", useAlternatives: true }));
    assert.equal(base, idempotencyRequestHash({ query: " TEA ", notes: "  " }));
  });

  it("resolveIdempotencyKey trims, and boundary lengths are exact", () => {
    assert.deepEqual(resolveIdempotencyKey("  abcdefgh  "), { key: "abcdefgh", source: "client" });
    assert.throws(() => resolveIdempotencyKey("abcdefg"), /8-128/);
    assert.equal(resolveIdempotencyKey("a".repeat(128)).key.length, 128);
  });

  it("parseMoneyToCents: whitespace, leading zeros, unsafe magnitude", () => {
    assert.equal(parseMoneyToCents(" 007.50 "), 750);
    assert.equal(parseMoneyToCents(""), null);
    assert.equal(parseMoneyToCents("7."), null);
    assert.equal(parseMoneyToCents(".50"), null);
    assert.equal(parseMoneyToCents("99999999999999999999.00"), null);
  });

  it("KNOWN GAP (pinned): capture status is not trimmed before comparison", () => {
    // " COMPLETED" parks in needs_attention. Fail-closed, so safe, but
    // a provider that pads status would park every capture.
    assert.equal(
      verifyCaptureDecision({
        captureStatus: " COMPLETED",
        amountValue: "7.50",
        amountCurrency: "EUR",
        expectedTotalCents: 750,
        expectedCurrency: "EUR",
      }).action,
      "needs_attention",
    );
  });

  it("totalsMatch rejects overflow and non-integer lines", () => {
    assert.equal(totalsMatch([{ qty: Number.MAX_SAFE_INTEGER, unitCents: 2 }], 0), false);
    assert.equal(totalsMatch([{ qty: 1.5, unitCents: 100 }], 150), false);
    assert.equal(totalsMatch([{ qty: 1, unitCents: -100 }], -100), false);
    assert.equal(totalsMatch([], 0), true);
  });
});

describe("ledger / reconciliation / webhook / secrets / outbox edges", () => {
  it("chargeback posts balanced; zero/negative/fractional amounts throw; fee 0 is a no-op", () => {
    const entries = [...postCapture("linden", "o1", 1000), ...postChargeback("linden", "o1", 1000)];
    assert.equal(ledgerInvariant(entries).ok, true);
    assert.equal(balances(entries).chargebacks, -1000); // balances() is credit - debit
    assert.deepEqual(postPlatformFee("linden", "o1", 0), []);
    for (const bad of [0, -1, 1.5]) assert.throws(() => postCapture("linden", "o1", bad));
    assert.throws(() => postRefund("linden", "o1", 0));
  });

  it("ledgerInvariant catches a hand-made unbalanced entry; partial-refund guards", () => {
    const [one] = postCapture("linden", "o1", 500);
    assert.equal(ledgerInvariant([one]).ok, false);
    assert.throws(() => assertPartialRefund(1000, 0, 0));
    assert.throws(() => assertPartialRefund(1000, 0, 1001));
    assert.doesNotThrow(() => assertPartialRefund(1000, 999, 1));
  });

  it("reconcile: exact match is clean; stuck boundary is strict; orphan COMPLETED is auto-heal-safe", () => {
    const now = 1_800_000_000_000;
    const ledger = [
      { orderId: "o1", paypalCaptureId: "c1", amountCents: 500, currency: "EUR", capturedAt: now },
    ];
    const provider = [
      {
        paypalCaptureId: "c1",
        orderId: "o1",
        amountCents: 500,
        currency: "EUR",
        status: "COMPLETED",
      },
    ];
    assert.deepEqual(reconcile(ledger, provider, now), []);
    const pending = [
      {
        orderId: "o2",
        paypalCaptureId: null,
        amountCents: 500,
        currency: "EUR",
        capturedAt: now - 900_000,
      },
    ];
    assert.deepEqual(reconcile(pending, [], now), []); // exactly 15min: not yet stuck
    assert.equal(reconcile(pending, [], now + 1)[0].kind, "stuck_pending");
    const orphan = reconcile(
      [],
      [
        {
          paypalCaptureId: "c9",
          orderId: "o9",
          amountCents: 1,
          currency: "EUR",
          status: "COMPLETED",
        },
      ],
      now,
    );
    assert.deepEqual(
      orphan.map((d) => [d.kind, d.autoHealSafe]),
      [["missing_capture", true]],
    );
  });

  it("webhook: malformed JSON / missing fields rejected even with a valid signature", async () => {
    const { createHmac } = await import("node:crypto");
    const secret = "phase5-test-secret";
    const p = new WebhookProcessor(hmacVerifier(secret));
    const send = (raw: string) =>
      p.handle(raw, {
        "x-awning-signature": createHmac("sha256", secret).update(raw).digest("hex"),
      });
    assert.equal(send("not json"), "rejected");
    assert.equal(send(JSON.stringify({ event_type: "X" })), "rejected");
    assert.equal(send(JSON.stringify({ id: "e9" })), "rejected");
    assert.equal(
      send(JSON.stringify({ id: "e10", event_type: "SOMETHING.ELSE", resource: {} })),
      "processed",
    );
  });

  it("secrets: env absent -> null; wrong key length and bad version throw", () => {
    assert.equal(secretBoxFromEnv({}), null);
    assert.throws(() => aesGcmBox(Buffer.from("short").toString("base64")), /32 bytes/);
    const box = secretBoxFromEnv({ AWNING_SECRETS_KEY: randomBytes(32).toString("base64") });
    assert.ok(box);
    assert.equal(box.decrypt(box.encrypt("s3cret")), "s3cret");
    assert.throws(() => box.decrypt("v2.aa.bb.cc"), /secret version/);
  });

  it("outbox: backoff is capped, future rows are skipped, duplicate ids deliver once", async () => {
    assert.ok(backoffMs(30, () => 0) <= 60_000);
    assert.equal(
      backoffMs(0, () => 0),
      1000,
    );
    const store = newStore();
    enqueue(store, {
      id: "future",
      shopId: "linden",
      kind: "notify",
      payload: {},
      createdAt: 10_000,
    });
    enqueue(store, { id: "dup", shopId: "linden", kind: "notify", payload: {}, createdAt: 0 });
    enqueue(store, { id: "dup", shopId: "linden", kind: "notify", payload: {}, createdAt: 0 });
    let delivered = 0;
    const result = await drainOutbox(store, 0, async () => {
      delivered += 1;
    });
    assert.equal(result.delivered, 1);
    assert.equal(delivered, 1);
  });

  it("orderEvent stamps id/at; quote verify rejects wrong key and short signature", () => {
    const now = new Date("2026-12-27T12:00:00Z");
    const ev = orderEvent(
      { shopId: "linden", orderId: "o1", actor: "system", kind: "captured" },
      now,
    );
    assert.match(ev.id, /^ev_/);
    assert.equal(ev.at, now.toISOString());
    const q = buildQuote(
      "q1",
      "linden",
      [{ productId: "p", name: "Tea", qty: 1, unitCents: 300, allergens: [] }],
      "EUR",
      1,
      now,
    );
    const sig = signQuote(q, "right-key");
    assert.equal(verifyQuote(q, sig, "wrong-key", now).ok, false);
    assert.equal(verifyQuote(q, "abcd", "right-key", now).ok, false);
  });

  it("signBody is key-order independent and tamper-evident", () => {
    const sig = signBody({ b: 2, a: { d: 4, c: 3 } });
    assert.equal(verifyBody({ a: { c: 3, d: 4 }, b: 2 }, sig), true);
    assert.equal(verifyBody({ a: { c: 3, d: 4 }, b: 3 }, sig), false);
    assert.equal(verifyBody({ b: 2 }, null), false);
    assert.equal(verifyBody({ b: 2 }, "not-hex"), false);
  });
});

describe("security headers module", () => {
  it("html profile carries CSP/frame/COOP/CORP; api profile omits them", () => {
    const html = securityHeaders({ profile: "html" });
    assert.match(html["content-security-policy"], /frame-ancestors 'none'/);
    assert.match(html["content-security-policy"], /object-src 'none'/);
    assert.equal(html["x-frame-options"], "DENY");
    assert.equal(html["x-content-type-options"], "nosniff");
    const api = securityHeaders({ profile: "api" });
    assert.equal(api["content-security-policy"], undefined);
    assert.equal(api["cross-origin-resource-policy"], undefined);
    assert.equal(api["x-content-type-options"], "nosniff");
  });

  it("HSTS + upgrade-insecure-requests only over https; report-only swaps the CSP name", () => {
    assert.equal(securityHeaders({ https: false })["strict-transport-security"], undefined);
    assert.match(securityHeaders({ https: true })["strict-transport-security"], /max-age=31536000/);
    assert.doesNotMatch(contentSecurityPolicy(false), /upgrade-insecure-requests/);
    assert.match(contentSecurityPolicy(true), /upgrade-insecure-requests/);
    const ro = securityHeaders({ cspReportOnly: true });
    assert.ok(ro["content-security-policy-report-only"]);
    assert.equal(ro["content-security-policy"], undefined);
  });

  it("applySecurityHeaders preserves status/body/set-cookie and overwrites weaker values", async () => {
    const original = new Response("hello", {
      status: 201,
      headers: { "x-frame-options": "SAMEORIGIN", "set-cookie": "a=1; Path=/" },
    });
    const hardened = applySecurityHeaders(original, { profile: "html", https: true });
    assert.equal(hardened.status, 201);
    assert.equal(await hardened.text(), "hello");
    assert.equal(hardened.headers.get("x-frame-options"), "DENY");
    assert.match(hardened.headers.get("set-cookie") ?? "", /a=1/);
    assert.ok(hardened.headers.get("strict-transport-security"));
  });

  it("missingSecurityHeaders reports exactly the absent names", () => {
    assert.deepEqual(missingSecurityHeaders(new Headers(securityHeaders())), []);
    const missing = missingSecurityHeaders({ "x-content-type-options": "nosniff" });
    assert.ok(missing.includes("content-security-policy"));
    assert.ok(!missing.includes("x-content-type-options"));
  });
});

describe("CORS allowlist decision", () => {
  it("parse: exact origins only, junk and paths dropped, wildcard kept only when explicit", () => {
    assert.deepEqual(
      parseOriginAllowlist(
        "https://agent.example/, https://shop.example:8443, not a url, https://x.example/path, ftp://y.example",
      ),
      ["https://agent.example", "https://shop.example:8443"],
    );
    assert.deepEqual(parseOriginAllowlist(undefined), []);
    assert.deepEqual(parseOriginAllowlist("*"), ["*"]);
  });

  it("decision: no origin or unlisted origin gets no CORS grant; listed origin is echoed", () => {
    const allow = ["https://agent.example"];
    assert.equal(corsDecision(null, allow).allowed, false);
    assert.equal(corsDecision("https://evil.example", allow).allowed, false);
    assert.equal(corsDecision("https://agent.example.evil.example", allow).allowed, false);
    const ok = corsDecision("https://agent.example", allow);
    assert.equal(ok.allowed, true);
    assert.equal(ok.headers["access-control-allow-origin"], "https://agent.example");
    assert.equal(ok.headers["access-control-allow-credentials"], undefined);
    assert.equal(ok.headers.vary, "Origin");
  });

  it("explicit wildcard is honoured but never with credentials", () => {
    const ok = corsDecision("https://anything.example", ["*"]);
    assert.equal(ok.headers["access-control-allow-origin"], "*");
    assert.equal(ok.headers["access-control-allow-credentials"], undefined);
  });
});
