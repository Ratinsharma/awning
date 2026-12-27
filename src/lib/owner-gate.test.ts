import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  constantTimeEqual,
  decideDemoOnlyAccess,
  decideOwnerAccess,
  parseOwnerToken,
  redactActionSnapshot,
  redactSnapshot,
  resolveGateConfig,
  TokenBucket,
  type AccessInput,
  type PresentedToken,
} from "./owner-gate.ts";

const TOKEN = "0123456789abcdef0123456789abcdef";

function input(presented: PresentedToken, secFetchSite: string | null = "same-origin"): AccessInput {
  return { presented, secFetchSite };
}
const anon = input({ token: null, via: null });
const wrong = input({ token: "wrong-token-wrong-token", via: "header" });
const correct = input({ token: TOKEN, via: "header" });

describe("resolveGateConfig", () => {
  it("production without token or demo is locked", () => {
    const config = resolveGateConfig({ NODE_ENV: "production" });
    assert.equal(config.mode, "locked");
    assert.equal(config.demoEnabled, false);
  });

  it("deployed (GROK_PROJECT_ID) without token is locked even if NODE_ENV is unset", () => {
    assert.equal(resolveGateConfig({ GROK_PROJECT_ID: "abc" }).mode, "locked");
  });

  it("local non-production without token is implicit demo, with a warning", () => {
    const config = resolveGateConfig({ NODE_ENV: "development" });
    assert.equal(config.mode, "demo-implicit");
    assert.ok(config.warning);
  });

  it("explicit demo without token is open demo, even in production", () => {
    const config = resolveGateConfig({ NODE_ENV: "production", AWNING_DEMO_MODE: "1" });
    assert.equal(config.mode, "demo-explicit");
    assert.ok(config.warning);
  });

  it("token wins over implicit demo; demo flag then only enables demo-only fns", () => {
    assert.equal(resolveGateConfig({ AWNING_OWNER_TOKEN: TOKEN }).mode, "token");
    const gated = resolveGateConfig({ NODE_ENV: "production", AWNING_OWNER_TOKEN: TOKEN, AWNING_DEMO_MODE: "1" });
    assert.equal(gated.mode, "token");
    assert.equal(gated.demoEnabled, true);
    assert.equal(resolveGateConfig({ AWNING_OWNER_TOKEN: TOKEN }).demoEnabled, false);
  });

  it("a too-short token fails closed instead of being accepted", () => {
    const config = resolveGateConfig({ NODE_ENV: "development", AWNING_OWNER_TOKEN: "short" });
    assert.equal(config.mode, "locked");
    assert.equal(decideOwnerAccess(config, input({ token: "short", via: "header" })).allowed, false);
  });

  it("only the exact value 1 enables demo mode", () => {
    assert.equal(resolveGateConfig({ NODE_ENV: "production", AWNING_DEMO_MODE: "true" }).mode, "locked");
    assert.equal(resolveGateConfig({ NODE_ENV: "production", AWNING_DEMO_MODE: "0" }).mode, "locked");
  });
});

describe("decideOwnerAccess", () => {
  const tokenConfig = resolveGateConfig({ NODE_ENV: "production", AWNING_OWNER_TOKEN: TOKEN });

  it("anonymous is denied when a token is configured (not demo)", () => {
    assert.equal(decideOwnerAccess(tokenConfig, anon).allowed, false);
  });

  it("wrong token is denied", () => {
    assert.equal(decideOwnerAccess(tokenConfig, wrong).allowed, false);
  });

  it("correct token is allowed via header, bearer and same-origin cookie", () => {
    assert.equal(decideOwnerAccess(tokenConfig, correct).allowed, true);
    assert.equal(decideOwnerAccess(tokenConfig, input({ token: TOKEN, via: "bearer" })).allowed, true);
    assert.equal(decideOwnerAccess(tokenConfig, input({ token: TOKEN, via: "cookie" })).allowed, true);
  });

  it("cookie auth is denied cross-site (CSRF), header auth is not ambient", () => {
    assert.equal(decideOwnerAccess(tokenConfig, input({ token: TOKEN, via: "cookie" }, "cross-site")).allowed, false);
    assert.equal(decideOwnerAccess(tokenConfig, input({ token: TOKEN, via: "cookie" }, "same-site")).allowed, false);
    assert.equal(decideOwnerAccess(tokenConfig, input({ token: TOKEN, via: "header" }, "cross-site")).allowed, true);
  });

  it("demo modes allow anonymous (judge demo keeps working)", () => {
    assert.equal(decideOwnerAccess(resolveGateConfig({ AWNING_DEMO_MODE: "1" }), anon).allowed, true);
    assert.equal(decideOwnerAccess(resolveGateConfig({ NODE_ENV: "development" }), anon).allowed, true);
  });

  it("locked mode denies everyone, even with a presented token", () => {
    const locked = resolveGateConfig({ NODE_ENV: "production" });
    assert.equal(decideOwnerAccess(locked, correct).allowed, false);
  });
});

describe("decideDemoOnlyAccess (restoreShop / runAttack)", () => {
  it("denied when demo is off, even for the owner", () => {
    const config = resolveGateConfig({ NODE_ENV: "production", AWNING_OWNER_TOKEN: TOKEN });
    assert.equal(decideDemoOnlyAccess(config, correct).allowed, false);
  });

  it("allowed anonymously in tokenless demo (judge reset)", () => {
    assert.equal(decideDemoOnlyAccess(resolveGateConfig({ AWNING_DEMO_MODE: "1" }), anon).allowed, true);
    assert.equal(decideDemoOnlyAccess(resolveGateConfig({ NODE_ENV: "development" }), anon).allowed, true);
  });

  it("gated demo (demo + token) still requires the token", () => {
    const config = resolveGateConfig({ NODE_ENV: "production", AWNING_OWNER_TOKEN: TOKEN, AWNING_DEMO_MODE: "1" });
    assert.equal(decideDemoOnlyAccess(config, anon).allowed, false);
    assert.equal(decideDemoOnlyAccess(config, wrong).allowed, false);
    assert.equal(decideDemoOnlyAccess(config, correct).allowed, true);
  });
});

describe("parseOwnerToken", () => {
  const headers = (map: Record<string, string>) => (name: string) => map[name] ?? null;

  it("prefers the explicit header, then bearer, then cookie", () => {
    assert.deepEqual(
      parseOwnerToken(headers({ "x-awning-owner-token": "h", authorization: "Bearer b", cookie: "awning_owner=c" })),
      { token: "h", via: "header" },
    );
    assert.deepEqual(parseOwnerToken(headers({ authorization: "Bearer b", cookie: "awning_owner=c" })), {
      token: "b",
      via: "bearer",
    });
    assert.deepEqual(parseOwnerToken(headers({ cookie: "other=1; awning_owner=c%20d; x=2" })), {
      token: "c d",
      via: "cookie",
    });
  });

  it("returns null when nothing usable is presented", () => {
    assert.deepEqual(parseOwnerToken(headers({})), { token: null, via: null });
    assert.deepEqual(parseOwnerToken(headers({ authorization: "Basic abc" })), { token: null, via: null });
    assert.deepEqual(parseOwnerToken(headers({ cookie: "awning_owner=" })), { token: null, via: null });
  });
});

describe("constantTimeEqual", () => {
  it("matches only identical strings", () => {
    assert.equal(constantTimeEqual(TOKEN, TOKEN), true);
    assert.equal(constantTimeEqual(TOKEN, TOKEN + "x"), false);
    assert.equal(constantTimeEqual(TOKEN, TOKEN.slice(1)), false);
    assert.equal(constantTimeEqual("", ""), true);
    assert.equal(constantTimeEqual("", "x"), false);
    assert.equal(constantTimeEqual("aa", "a"), false);
  });
});

describe("redactSnapshot", () => {
  const snapshot = {
    shop: { id: "linden", name: "Linden", live: true },
    mode: "live",
    products: [{ sku: "TEA", priceCents: 300, paypalProductId: "PROD-123" }],
    orders: [{ id: "o1", paypalOrderId: "PAY-1", paypalCaptureId: "CAP-1", cartSignature: "sig", notes: "hi" }],
    gaps: [{ id: "g1", query: "gf brownie" }],
    agents: [{ agentName: "rogue", asks: 9 }],
    blocked: [{ id: "o2", reason: "cap", notes: "secret" }],
  };

  it("strips orders, PayPal IDs, gaps, agents and blocked notes; keeps the menu", () => {
    const redacted = redactSnapshot(snapshot);
    assert.deepEqual(redacted.orders, []);
    assert.deepEqual(redacted.gaps, []);
    assert.deepEqual(redacted.agents, []);
    assert.deepEqual(redacted.blocked, []);
    assert.equal(redacted.products[0].paypalProductId, null);
    assert.equal(redacted.products[0].sku, "TEA");
    assert.equal(redacted.shop.name, "Linden");
    assert.equal(JSON.stringify(redacted).includes("PAY-1"), false);
    assert.equal(JSON.stringify(redacted).includes("sig"), false);
  });

  it("does not mutate the original snapshot", () => {
    redactSnapshot(snapshot);
    assert.equal(snapshot.orders.length, 1);
    assert.equal(snapshot.products[0].paypalProductId, "PROD-123");
  });

  it("redactActionSnapshot redacts the embedded snapshot only", () => {
    const action = { ok: true, summary: "quoted", snapshot };
    const redacted = redactActionSnapshot(action);
    assert.equal(redacted.ok, true);
    assert.deepEqual(redacted.snapshot.orders, []);
  });
});

describe("TokenBucket", () => {
  it("allows the burst, then denies, then refills over time", () => {
    const bucket = new TokenBucket(3, 1); // 3 burst, 1/sec
    assert.equal(bucket.take("ip", 0), true);
    assert.equal(bucket.take("ip", 0), true);
    assert.equal(bucket.take("ip", 0), true);
    assert.equal(bucket.take("ip", 0), false);
    assert.equal(bucket.take("other-ip", 0), true);
    assert.equal(bucket.take("ip", 1000), true);
    assert.equal(bucket.take("ip", 1000), false);
  });
});
