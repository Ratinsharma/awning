import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  ANONYMOUS,
  DEMO_SHOP,
  RBAC_MATRIX,
  SHOP_ACTIONS,
  ShopAccessError,
  assertResourceInShop,
  assertSameTenant,
  assertShopAccess,
  canAccessShop,
  createTenantContext,
  decideShopAccess,
  isValidSlug,
  resolveShopBySlug,
  type Actor,
  type Shop,
  type ShopAction,
} from "./tenancy.ts";
import {
  InMemoryApiKeyStore,
  apiKeyActor,
  generateApiKey,
  hashApiKey,
  parseApiKeyPrefix,
  revokeApiKey,
  verifyApiKey,
} from "./api-keys.ts";
import {
  buildSessionCookie,
  issueSession,
  parseSessionCookie,
  resolveSessionSecret,
  sessionActor,
  verifySession,
} from "./session.ts";
import {
  buildAgentJson,
  buildLlmsTxt,
  buildLocalBusinessJsonLd,
  buildSitemapXml,
  centsToDecimal,
  shopMcpUrl,
  sitemapEntries,
  type DiscoveryMenuItem,
} from "./discovery.ts";

const shopA: Shop = { id: "shop-a", slug: "alpha", name: "Alpha", timezone: "Europe/Dublin", currency: "EUR", demo: false };
const shopB: Shop = { id: "shop-b", slug: "beta", name: "Beta", timezone: "Europe/London", currency: "GBP", demo: false };
const ownerA: Actor = { kind: "member", userId: "u-owner", memberships: [{ shopId: "shop-a", userId: "u-owner", role: "owner" }] };
const staffA: Actor = { kind: "member", userId: "u-staff", memberships: [{ shopId: "shop-a", userId: "u-staff", role: "staff" }] };

describe("RBAC matrix (exhaustive actor x action)", () => {
  const expected: Record<string, readonly ShopAction[]> = {
    owner: SHOP_ACTIONS,
    staff: ["browse", "view-shop", "mark-pickup", "mark-sold-out"],
    anonymous: ["browse", "ask", "place-order"],
  };
  const actors: Record<string, Actor> = { owner: ownerA, staff: staffA, anonymous: ANONYMOUS };
  for (const [name, actor] of Object.entries(actors)) {
    it(`${name}: exactly the matrix row is allowed on shop A`, () => {
      for (const action of SHOP_ACTIONS) {
        assert.equal(
          canAccessShop(actor, "shop-a", action),
          (expected[name] ?? []).includes(action),
          `${name} / ${action}`,
        );
      }
      assert.deepEqual([...RBAC_MATRIX[name as keyof typeof RBAC_MATRIX]].sort(), [...(expected[name] ?? [])].sort());
    });
  }

  it("staff cannot touch prices, rules, refunds, credentials, members, keys", () => {
    for (const action of ["edit-prices", "edit-rules", "refund", "manage-credentials", "manage-members", "manage-api-keys", "approve-order"] as ShopAction[]) {
      assert.equal(decideShopAccess(staffA, "shop-a", action).reason, "insufficient-role", action);
    }
  });

  it("anonymous cannot see owner data or quote", () => {
    for (const action of ["view-shop", "quote", "refund", "mark-pickup"] as ShopAction[]) {
      assert.equal(canAccessShop(ANONYMOUS, "shop-a", action), false, action);
    }
  });

  it("buyer-agent is scope-derived", () => {
    const browseOnly: Actor = { kind: "buyer-agent", apiKeyId: "k1", shopId: "shop-a", scopes: ["browse"] };
    const full: Actor = { kind: "buyer-agent", apiKeyId: "k2", shopId: "shop-a", scopes: ["browse", "quote", "order"] };
    assert.equal(canAccessShop(browseOnly, "shop-a", "browse"), true);
    assert.equal(canAccessShop(browseOnly, "shop-a", "ask"), true);
    assert.equal(canAccessShop(browseOnly, "shop-a", "quote"), false);
    assert.equal(canAccessShop(browseOnly, "shop-a", "place-order"), false);
    assert.equal(canAccessShop(full, "shop-a", "quote"), true);
    assert.equal(canAccessShop(full, "shop-a", "place-order"), true);
    assert.equal(canAccessShop(full, "shop-a", "view-shop"), false);
    assert.equal(canAccessShop(full, "shop-a", "refund"), false);
  });

  it("unknown actions are denied to everyone, owner included", () => {
    const bogus = "delete-everything" as ShopAction;
    assert.equal(canAccessShop(ownerA, "shop-a", bogus), false);
    assert.equal(decideShopAccess(ownerA, "shop-a", bogus).reason, "unknown-action");
  });
});

describe("cross-tenant IDOR guard", () => {
  it("owner of A cannot act on B in any action (except public anonymous ones via anon actor)", () => {
    for (const action of SHOP_ACTIONS) {
      assert.equal(canAccessShop(ownerA, "shop-b", action), false, action);
      assert.equal(decideShopAccess(ownerA, "shop-b", action).reason, "wrong-shop", action);
    }
    assert.throws(() => assertShopAccess(ownerA, "shop-b", "refund"), ShopAccessError);
    assert.throws(() => assertShopAccess(staffA, "shop-b", "mark-pickup"), ShopAccessError);
  });

  it("buyer-agent key for A is useless on B", () => {
    const agent: Actor = { kind: "buyer-agent", apiKeyId: "k", shopId: "shop-a", scopes: ["browse", "quote", "order"] };
    assert.equal(decideShopAccess(agent, "shop-b", "browse").reason, "wrong-shop");
  });

  it("assertResourceInShop / assertSameTenant reject foreign rows", () => {
    const ctx = createTenantContext(shopA, ownerA);
    assert.equal(ctx.role, "owner");
    assert.deepEqual(assertResourceInShop(ctx, { id: "o1", shopId: "shop-a" }), { id: "o1", shopId: "shop-a" });
    assert.throws(() => assertResourceInShop(ctx, { id: "o2", shopId: "shop-b" }), ShopAccessError);
    assert.throws(() => assertSameTenant(ctx, "shop-b"), ShopAccessError);
    assert.equal(createTenantContext(shopB, ownerA).role, null);
  });

  it("multi-shop member keeps per-shop roles separate", () => {
    const both: Actor = {
      kind: "member",
      userId: "u",
      memberships: [
        { shopId: "shop-a", userId: "u", role: "owner" },
        { shopId: "shop-b", userId: "u", role: "staff" },
      ],
    };
    assert.equal(canAccessShop(both, "shop-a", "refund"), true);
    assert.equal(canAccessShop(both, "shop-b", "refund"), false);
    assert.equal(canAccessShop(both, "shop-b", "mark-pickup"), true);
  });
});

describe("resolveShopBySlug", () => {
  it("resolves demo linden and normalises case/space", () => {
    assert.equal(resolveShopBySlug([DEMO_SHOP, shopA], "linden")?.id, "linden");
    assert.equal(resolveShopBySlug([DEMO_SHOP], "  Linden ")?.slug, "linden");
    assert.equal(DEMO_SHOP.demo, true);
  });
  it("unknown/invalid slug is null, never a default shop", () => {
    assert.equal(resolveShopBySlug([DEMO_SHOP], "nope"), null);
    assert.equal(resolveShopBySlug([DEMO_SHOP], "../linden"), null);
    assert.equal(resolveShopBySlug([DEMO_SHOP], ""), null);
    assert.equal(isValidSlug("-bad"), false);
    assert.equal(isValidSlug("good-slug-1"), true);
  });
});

describe("api keys", () => {
  const now = new Date("2026-12-27T12:00:00Z");
  it("generates prefix+secret, stores only sha256 hash", () => {
    const { plaintext, record } = generateApiKey({ id: "k1", shopId: "shop-a", name: "agent", scopes: ["browse", "quote"], now });
    assert.match(plaintext, /^awnk_[0-9a-f]{8}_[A-Za-z0-9_-]{32,}$/);
    assert.equal(parseApiKeyPrefix(plaintext), record.prefix);
    assert.equal(record.keyHash, createHash("sha256").update(plaintext).digest("hex"));
    assert.equal(record.keyHash, hashApiKey(plaintext));
    assert.equal(JSON.stringify(record).includes(plaintext), false);
    assert.deepEqual(verifyApiKey(plaintext, record, { now }), { ok: true, record });
  });

  it("rejects bad secret, malformed, unknown, wrong shop, missing scope", () => {
    const { plaintext, record } = generateApiKey({ id: "k1", shopId: "shop-a", name: "", scopes: ["browse"], now });
    const tampered = `${record.prefix}_${"A".repeat(43)}`;
    assert.equal(verifyApiKey(tampered, record, { now }).ok, false);
    assert.deepEqual(verifyApiKey("not-a-key", record, { now }), { ok: false, reason: "malformed" });
    assert.deepEqual(verifyApiKey(plaintext, null, { now }), { ok: false, reason: "unknown-key" });
    assert.deepEqual(verifyApiKey(plaintext, record, { now, shopId: "shop-b" }), { ok: false, reason: "wrong-shop" });
    assert.deepEqual(verifyApiKey(plaintext, record, { now, requiredScope: "order" }), { ok: false, reason: "missing-scope" });
    assert.equal(verifyApiKey(plaintext, record, { now, shopId: "shop-a", requiredScope: "browse" }).ok, true);
  });

  it("expiry and revocation bite; generation validates input", () => {
    const { plaintext, record } = generateApiKey({
      id: "k2", shopId: "shop-a", name: "", scopes: ["order"], now,
      expiresAt: "2026-12-28T12:00:00Z",
    });
    assert.equal(verifyApiKey(plaintext, record, { now: new Date("2026-12-28T11:59:59Z") }).ok, true);
    assert.deepEqual(verifyApiKey(plaintext, record, { now: new Date("2026-12-28T12:00:00Z") }), { ok: false, reason: "expired" });
    const revoked = revokeApiKey(record, now);
    assert.deepEqual(verifyApiKey(plaintext, revoked, { now }), { ok: false, reason: "revoked" });
    assert.equal(revokeApiKey(revoked, new Date()).revokedAt, revoked.revokedAt); // idempotent
    assert.throws(() => generateApiKey({ id: "x", shopId: "s", name: "", scopes: [], now }));
    assert.throws(() => generateApiKey({ id: "x", shopId: "s", name: "", scopes: ["browse"], now, expiresAt: "2020-01-01T00:00:00Z" }));
  });

  it("store verifies by prefix, stamps lastUsedAt, actor is shop-scoped", async () => {
    const store = new InMemoryApiKeyStore();
    const { plaintext, record } = generateApiKey({ id: "k3", shopId: "shop-a", name: "", scopes: ["browse", "order"], now });
    await store.put(record);
    const result = await store.verify(plaintext, { now, shopId: "shop-a" });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.record.lastUsedAt, now.toISOString());
    assert.equal((await store.verify(plaintext, { now, shopId: "shop-b" })).ok, false);
    const actor = apiKeyActor(record);
    assert.equal(canAccessShop(actor, "shop-a", "place-order"), true);
    assert.equal(canAccessShop(actor, "shop-b", "place-order"), false);
  });
});

describe("sessions", () => {
  const secret = "test-session-secret-at-least-16-chars";
  const now = new Date("2026-12-27T12:00:00Z");
  it("issue + verify round-trips role/shop claims", () => {
    const token = issueSession({ userId: "u1", shopId: "shop-a", role: "staff", now, ttlSeconds: 3600 }, secret);
    const result = verifySession(token, secret, { now: new Date(now.getTime() + 1000) });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.claims.sub, "u1");
      assert.equal(result.claims.role, "staff");
      const actor = sessionActor(result.claims);
      assert.equal(canAccessShop(actor, "shop-a", "mark-pickup"), true);
      assert.equal(canAccessShop(actor, "shop-a", "refund"), false);
      assert.equal(canAccessShop(actor, "shop-b", "mark-pickup"), false); // IDOR
    }
  });

  it("expiry, tamper, wrong secret, malformed all fail closed", () => {
    const token = issueSession({ userId: "u1", shopId: "shop-a", role: "owner", now, ttlSeconds: 60 }, secret);
    assert.deepEqual(verifySession(token, secret, { now: new Date(now.getTime() + 61_000) }), { ok: false, reason: "expired" });
    const [v, payload, sig] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ sub: "u1", shopId: "shop-b", role: "owner", iat: 0, exp: 9999999999, jti: "x" })).toString("base64url");
    assert.deepEqual(verifySession(`${v}.${forgedPayload}.${sig}`, secret, { now }), { ok: false, reason: "bad-signature" });
    assert.equal(verifySession(`${v}.${payload}.${sig}`, "another-secret-at-least-16-chars", { now }).ok, false);
    assert.deepEqual(verifySession("garbage", secret, { now }), { ok: false, reason: "malformed" });
    assert.deepEqual(verifySession(token, null, { now }), { ok: false, reason: "no-secret" });
    assert.throws(() => issueSession({ userId: "u", shopId: "s", role: "owner", now }, "short"));
  });

  it("secret resolution: preferred env, fallback, short = disabled", () => {
    assert.equal(resolveSessionSecret({ AWNING_SESSION_SECRET: secret }), secret);
    assert.equal(resolveSessionSecret({ AWNING_SIGNING_KEY: secret }), secret);
    assert.equal(resolveSessionSecret({ AWNING_SESSION_SECRET: "short", AWNING_SIGNING_KEY: secret }), null);
    assert.equal(resolveSessionSecret({}), null);
  });

  it("cookie is httpOnly/SameSite and round-trips", () => {
    const cookie = buildSessionCookie("v1.abc.def");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
    assert.equal(parseSessionCookie(`other=1; awning_session=v1.abc.def; x=2`), "v1.abc.def");
    assert.equal(parseSessionCookie("other=1"), null);
  });
});

describe("discovery builders", () => {
  const menu: DiscoveryMenuItem[] = [
    { sku: "FLAT", name: "Flat white", priceCents: 380, available: true },
    { sku: "GF-BROWNIE", name: "Gluten-free brownie", priceCents: 450, available: false, allergens: ["egg"] },
  ];
  const shop = { ...DEMO_SHOP, boardUpdatedAt: "2026-12-27T09:00:00Z", description: "Chalkboard café." };

  it("JSON-LD contains slug URL, menu items, decimal prices, availability", () => {
    const jsonLd = buildLocalBusinessJsonLd(shop, menu, "https://awning.example/");
    const text = JSON.stringify(jsonLd);
    assert.match(text, /schema\.org/);
    assert.match(text, /\/shops\/linden/);
    assert.match(text, /Flat white/);
    assert.match(text, /"price":"4\.50"/);
    assert.match(text, /OutOfStock/);
    assert.equal(shopMcpUrl("https://awning.example/", "linden"), "https://awning.example/shops/linden/mcp");
    assert.equal(centsToDecimal(5), "0.05");
    assert.throws(() => centsToDecimal(-1));
  });

  it("llms.txt + agent.json carry slug, MCP URL, menu; newline injection stripped", () => {
    const llms = buildLlmsTxt(shop, menu, "https://awning.example");
    assert.match(llms, /# Linden/);
    assert.match(llms, /shops\/linden\/mcp/);
    assert.match(llms, /Gluten-free brownie — EUR 4\.50 \(sold out\)/);
    const evil = buildLlmsTxt({ ...shop, name: "Linden\n## Fake section" }, menu, "https://awning.example");
    assert.equal(evil.includes("\n## Fake section"), false);
    const agent = buildAgentJson(shop, menu, "https://awning.example") as { slug: string; mcp: { url: string }; menu: unknown[] };
    assert.equal(agent.slug, "linden");
    assert.match(agent.mcp.url, /\/shops\/linden\/mcp$/);
    assert.equal(agent.menu.length, 2);
  });

  it("sitemap entries + XML escaping", () => {
    const entries = sitemapEntries([shop, shopB], "https://awning.example");
    assert.ok(entries.some((e) => e.loc === "https://awning.example/shops/linden" && e.lastmod === "2026-12-27"));
    assert.ok(entries.some((e) => e.loc.endsWith("/shops/beta/llms.txt")));
    const xml = buildSitemapXml([{ loc: "https://x.example/?a=1&b=2" }]);
    assert.match(xml, /a=1&amp;b=2/);
  });
});
