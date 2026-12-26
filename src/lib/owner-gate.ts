/**
 * Phase 0 owner gate — pure decision logic (no I/O, no Node imports).
 *
 * This module is imported only by `owner-gate.server.ts` (server) and by
 * `owner-gate.test.ts` (node --experimental-strip-types). It must never be
 * imported from a client/dual module: it deals with the owner token.
 *
 * Modes (resolved from env, see resolveGateConfig):
 *  - "token":          AWNING_OWNER_TOKEN set (>=16 chars). Owner functions
 *                      require that token. Demo flag may also be on (gated
 *                      judge demo: demo-only functions exist but still need
 *                      the token).
 *  - "demo-explicit":  AWNING_DEMO_MODE=1 and no owner token. Everything is
 *                      open, including restore. ONLY safe on a throwaway
 *                      sandbox tenant with no live PayPal credentials.
 *  - "demo-implicit":  Non-production, not deployed, no token, no demo flag.
 *                      Local judge/dev demo works out of the box; the server
 *                      wrapper logs a loud warning.
 *  - "locked":         Production (or deployed) with no token and no demo
 *                      flag, or a too-short token. Owner functions are
 *                      denied to everyone. Fail closed.
 *
 * This is a Phase 0 stopgap, not identity: one shared secret, no per-user
 * accounts, no RBAC, no MFA. Better Auth + shop_members roles replace it.
 */

export type GateMode = "token" | "demo-explicit" | "demo-implicit" | "locked";

export type GateConfig = {
  mode: GateMode;
  /** Demo-only functions (restoreShop, runAttack) exist at all. */
  demoEnabled: boolean;
  /** A usable owner token is configured. */
  tokenConfigured: boolean;
  /** The configured token itself. Server-side only; never serialise. */
  ownerToken: string | null;
  /** Human-readable misconfiguration, for server logs (not client errors). */
  warning: string | null;
};

export const OWNER_COOKIE = "awning_owner";
export const OWNER_HEADER = "x-awning-owner-token";
export const MIN_TOKEN_LENGTH = 16;

type EnvLike = Record<string, string | undefined>;

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveGateConfig(env: EnvLike): GateConfig {
  const token = clean(env.AWNING_OWNER_TOKEN);
  const demoFlag = clean(env.AWNING_DEMO_MODE) === "1";
  // GROK_PROJECT_ID is written by the deployer on every publish (see
  // env.server.ts isWorkspacePreview), so its presence means "deployed"
  // even if NODE_ENV was not set to production by the host.
  const deployed = clean(env.NODE_ENV) === "production" || clean(env.GROK_PROJECT_ID) !== undefined;

  if (token !== undefined && token.length < MIN_TOKEN_LENGTH) {
    return {
      mode: "locked",
      demoEnabled: false,
      tokenConfigured: false,
      ownerToken: null,
      warning: `AWNING_OWNER_TOKEN is set but shorter than ${MIN_TOKEN_LENGTH} characters; owner functions are locked. Generate one with: openssl rand -hex 32`,
    };
  }
  if (token !== undefined) {
    return {
      mode: "token",
      demoEnabled: demoFlag,
      tokenConfigured: true,
      ownerToken: token,
      warning: demoFlag
        ? "AWNING_DEMO_MODE=1 with an owner token: demo-only functions (restore/attack) are enabled but still require the owner token."
        : null,
    };
  }
  if (demoFlag) {
    return {
      mode: "demo-explicit",
      demoEnabled: true,
      tokenConfigured: false,
      ownerToken: null,
      warning:
        "AWNING_DEMO_MODE=1 and no AWNING_OWNER_TOKEN: ALL owner functions are open to anyone, including refund and restore. Sandbox/demo tenant only — never with a real shop or live PayPal credentials.",
    };
  }
  if (!deployed) {
    return {
      mode: "demo-implicit",
      demoEnabled: true,
      tokenConfigured: false,
      ownerToken: null,
      warning:
        "No AWNING_OWNER_TOKEN set and not production: running in implicit local demo mode, owner functions are open. Set AWNING_OWNER_TOKEN (and AWNING_DEMO_MODE=1 only for a judge demo) before deploying.",
    };
  }
  return {
    mode: "locked",
    demoEnabled: false,
    tokenConfigured: false,
    ownerToken: null,
    warning:
      "Production with no AWNING_OWNER_TOKEN and no AWNING_DEMO_MODE=1: owner functions are denied to everyone. Set AWNING_OWNER_TOKEN to operate the shop.",
  };
}

/**
 * Length-independent-ish string equality: always scans the longer input and
 * folds the length difference into the accumulator. The server wrapper
 * injects a node:crypto timingSafeEqual-over-SHA-256 compare; this pure
 * version is the tested fallback and keeps this file dependency-free.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i % Math.max(a.length, 1)) || 0) ^ (b.charCodeAt(i % Math.max(b.length, 1)) || 0);
  }
  return diff === 0 && a.length === b.length;
}

export type PresentedToken = {
  token: string | null;
  /** Cookie auth is ambient, so it additionally needs a CSRF check. */
  via: "header" | "bearer" | "cookie" | null;
};

/** Extract the owner token from request headers (header > bearer > cookie). */
export function parseOwnerToken(getHeader: (name: string) => string | null): PresentedToken {
  const header = getHeader(OWNER_HEADER)?.trim();
  if (header) return { token: header, via: "header" };
  const auth = getHeader("authorization")?.trim();
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, "").trim();
    if (token) return { token, via: "bearer" };
  }
  const cookie = getHeader("cookie");
  if (cookie) {
    for (const part of cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      if (part.slice(0, eq).trim() === OWNER_COOKIE) {
        const raw = part.slice(eq + 1).trim();
        if (!raw) break;
        try {
          return { token: decodeURIComponent(raw), via: "cookie" };
        } catch {
          return { token: raw, via: "cookie" };
        }
      }
    }
  }
  return { token: null, via: null };
}

export type AccessDecision = { allowed: boolean; reason: string };

export type AccessInput = {
  presented: PresentedToken;
  /** Sec-Fetch-Site header value, if the client sent one. */
  secFetchSite: string | null;
  compare?: (a: string, b: string) => boolean;
};

/**
 * May this request perform owner functions / see owner data?
 * Deny-by-default: only a valid token, or an explicitly/implicitly open
 * demo with no token configured, is allowed.
 */
export function decideOwnerAccess(config: GateConfig, input: AccessInput): AccessDecision {
  if (config.mode === "demo-explicit" || config.mode === "demo-implicit") {
    return { allowed: true, reason: config.mode };
  }
  if (config.mode === "locked" || !config.ownerToken) {
    return { allowed: false, reason: "locked" };
  }
  const { token, via } = input.presented;
  if (!token || !via) return { allowed: false, reason: "no-token" };
  // Ambient cookie auth must not be rideable cross-site. Header/bearer
  // tokens are not ambient, so they need no fetch-metadata check.
  if (via === "cookie" && input.secFetchSite && input.secFetchSite !== "same-origin" && input.secFetchSite !== "none") {
    return { allowed: false, reason: "cross-site-cookie" };
  }
  const compare = input.compare ?? constantTimeEqual;
  return compare(token, config.ownerToken)
    ? { allowed: true, reason: "owner-token" }
    : { allowed: false, reason: "bad-token" };
}

/**
 * Demo-only functions (restoreShop wipe, runAttack flood): they exist only
 * when demo is enabled, and when an owner token is configured they still
 * require it. In a tokenless demo they are open — that is the judge reset
 * button, and why tokenless demo must never hold real data.
 */
export function decideDemoOnlyAccess(config: GateConfig, input: AccessInput): AccessDecision {
  if (!config.demoEnabled) return { allowed: false, reason: "demo-disabled" };
  if (!config.tokenConfigured) return { allowed: true, reason: config.mode };
  return decideOwnerAccess(config, input);
}

export class OwnerAuthError extends Error {
  readonly status = 403;
  constructor() {
    super(
      "Owner authentication required. Present the owner token (x-awning-owner-token header, Bearer token, or awning_owner cookie), or run the demo with AWNING_DEMO_MODE=1.",
    );
    this.name = "OwnerAuthError";
  }
}

export class RateLimitError extends Error {
  readonly status = 429;
  constructor() {
    super("Too many requests. Wait a minute and try again.");
    this.name = "RateLimitError";
  }
}

/**
 * Structural mirror of the sensitive parts of ShopSnapshot (shop.server.ts).
 * Declared here so this pure module never imports server code. Redaction is
 * shape-preserving — same fields, owner data emptied/nulled — so existing
 * routes/components render a public menu instead of crashing.
 */
export type RedactableSnapshot = {
  products: { paypalProductId: string | null }[];
  orders: unknown[];
  gaps: unknown[];
  agents: unknown[];
  blocked: unknown[];
};

/**
 * Public view of the shop: menu, prices, allergens, rules and live flag
 * stay; order history (PayPal order/capture IDs, cart signatures, buyer
 * notes, agent names), demand gaps, agent stats and blocked-order notes
 * never reach anonymous callers.
 */
export function redactSnapshot<T extends RedactableSnapshot>(snapshot: T): T {
  return {
    ...snapshot,
    products: snapshot.products.map((p) => ({ ...p, paypalProductId: null })),
    orders: [],
    gaps: [],
    agents: [],
    blocked: [],
  };
}

/** Redact the snapshot embedded in an Action result (buyer functions). */
export function redactActionSnapshot<T extends { snapshot: RedactableSnapshot }>(action: T): T {
  return { ...action, snapshot: redactSnapshot(action.snapshot) };
}

/**
 * In-memory token bucket. Single-instance only (a restart resets it, and
 * N replicas each get their own) — Phase 0 abuse brake, not a quota
 * system. Clock is injected for tests.
 */
export class TokenBucket {
  private buckets = new Map<string, { tokens: number; updatedAt: number }>();

  private capacity: number;
  private refillPerSecond: number;

  constructor(capacity: number, refillPerSecond: number) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
  }

  /** Consume one token for `key`; false when the bucket is empty. */
  take(key: string, nowMs: number): boolean {
    const existing = this.buckets.get(key);
    const elapsedSeconds = existing ? Math.max(0, (nowMs - existing.updatedAt) / 1000) : 0;
    const tokens = Math.min(this.capacity, (existing?.tokens ?? this.capacity) + elapsedSeconds * this.refillPerSecond);
    if (tokens < 1) {
      this.buckets.set(key, { tokens, updatedAt: nowMs });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, updatedAt: nowMs });
    // Bound memory: an attacker spraying unique keys must not grow this
    // map without limit. Full buckets carry no information worth keeping.
    if (this.buckets.size > 10_000) {
      for (const [k, v] of this.buckets) {
        if (v.tokens >= this.capacity - 1) this.buckets.delete(k);
      }
    }
    return true;
  }
}
