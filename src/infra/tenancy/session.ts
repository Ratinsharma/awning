/**
 * Signed, expiring session tokens — the evolution of the Phase 0 shared
 * owner token (src/lib/owner-gate.ts) into per-user, per-shop claims.
 *
 * Format: `v1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`
 * Claims: sub (user id), shopId, role (owner|staff), iat, exp, jti.
 * Verification is constant-time over the signature and fail-closed:
 * malformed, tampered, expired, or wrong-secret tokens are all rejected
 * with a reason code (for logs; clients just see 401).
 *
 * Honest limits / deferred: this is NOT Better Auth. Full Better Auth
 * wiring (magic link / phone OTP, account recovery, MFA before connecting
 * payments or approving large refunds — PLAN §3 Phase 0) is deferred; the
 * scaffold under src/lib/auth remains unwired to shop roles. There is no
 * server-side revocation list yet: a leaked token lives until `exp`, so
 * keep TTLs short (default 12h) and rotate the secret to kill all sessions.
 * Secret: AWNING_SESSION_SECRET (preferred) or AWNING_SIGNING_KEY, >=16
 * chars. No dev fallback — unset/short secret means sessions cannot be
 * issued or verified (fail closed, unlike sign.ts's labelled dev key).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Actor, ShopRole } from "./tenancy.ts";

export type SessionClaims = {
  sub: string;
  shopId: string;
  role: ShopRole;
  /** Issued-at, seconds since epoch. */
  iat: number;
  /** Expiry, seconds since epoch. Token is invalid at and after exp. */
  exp: number;
  /** Unique token id, for future revocation/audit. */
  jti: string;
};

export const SESSION_COOKIE = "awning_session";
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const MIN_SESSION_SECRET_LENGTH = 16;

/** Resolve the HMAC secret from env; null = sessions disabled (fail closed). */
export function resolveSessionSecret(env: Record<string, string | undefined>): string | null {
  for (const name of ["AWNING_SESSION_SECRET", "AWNING_SIGNING_KEY"] as const) {
    const value = env[name]?.trim();
    if (value) return value.length >= MIN_SESSION_SECRET_LENGTH ? value : null;
  }
  return null;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function sign(payloadB64: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(`v1.${payloadB64}`).digest();
}

export type IssueSessionInput = {
  userId: string;
  shopId: string;
  role: ShopRole;
  ttlSeconds?: number;
  now?: Date;
  jti?: string;
};

export function issueSession(input: IssueSessionInput, secret: string): string {
  if (!secret || secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error("issueSession: secret missing or too short (sessions disabled)");
  }
  if (!input.userId || !input.shopId) throw new Error("issueSession: userId and shopId are required");
  if (input.role !== "owner" && input.role !== "staff") throw new Error("issueSession: unknown role");
  const ttl = input.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  if (!(ttl > 0)) throw new Error("issueSession: ttlSeconds must be positive");
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const claims: SessionClaims = {
    sub: input.userId,
    shopId: input.shopId,
    role: input.role,
    iat,
    exp: iat + ttl,
    jti: input.jti ?? randomBytes(16).toString("hex"),
  };
  const payload = b64url(JSON.stringify(claims));
  return `v1.${payload}.${b64url(sign(payload, secret))}`;
}

export type SessionVerifyResult =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: "malformed" | "bad-signature" | "expired" | "not-yet-valid" | "bad-claims" | "no-secret" };

function isClaims(value: unknown): value is SessionClaims {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.sub === "string" && c.sub.length > 0 &&
    typeof c.shopId === "string" && c.shopId.length > 0 &&
    (c.role === "owner" || c.role === "staff") &&
    typeof c.iat === "number" && Number.isFinite(c.iat) &&
    typeof c.exp === "number" && Number.isFinite(c.exp) &&
    typeof c.jti === "string" && c.jti.length > 0
  );
}

export function verifySession(
  token: string,
  secret: string | null,
  options: { now?: Date; clockSkewSeconds?: number } = {},
): SessionVerifyResult {
  if (!secret || secret.length < MIN_SESSION_SECRET_LENGTH) return { ok: false, reason: "no-secret" };
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    return { ok: false, reason: "malformed" };
  }
  const payload = parts[1];
  const presentedSig = Buffer.from(parts[2], "base64url");
  const expectedSig = sign(payload, secret);
  if (presentedSig.length !== expectedSig.length || !timingSafeEqual(presentedSig, expectedSig)) {
    return { ok: false, reason: "bad-signature" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad-claims" };
  }
  if (!isClaims(parsed)) return { ok: false, reason: "bad-claims" };
  const nowSec = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const skew = options.clockSkewSeconds ?? 60;
  if (parsed.iat > nowSec + skew) return { ok: false, reason: "not-yet-valid" };
  if (parsed.exp <= nowSec) return { ok: false, reason: "expired" };
  return { ok: true, claims: parsed };
}

/**
 * Actor for tenancy.decideShopAccess from verified claims. The claim is a
 * single-shop membership: even an owner session for shop A is a stranger
 * to shop B (IDOR guard). Re-check membership in DB for sensitive actions
 * so role revocation does not wait for token expiry.
 */
export function sessionActor(claims: SessionClaims): Actor {
  return {
    kind: "member",
    userId: claims.sub,
    memberships: [{ shopId: claims.shopId, userId: claims.sub, role: claims.role }],
  };
}

/** httpOnly session cookie (PLAN §3: httpOnly/Secure/SameSite). Secure is
 *  on unless explicitly disabled for local http dev. */
export function buildSessionCookie(
  token: string,
  options: { maxAgeSeconds?: number; secure?: boolean } = {},
): string {
  const maxAge = options.maxAgeSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure !== false) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(options: { secure?: boolean } = {}): string {
  return buildSessionCookie("", { maxAgeSeconds: 0, ...(options.secure !== undefined ? { secure: options.secure } : {}) });
}

/** Extract the session token from a Cookie header value. */
export function parseSessionCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      const raw = part.slice(eq + 1).trim();
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}
