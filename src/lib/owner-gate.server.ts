import { createHash, timingSafeEqual } from "node:crypto";
import { getRequest } from "@tanstack/react-start/server";
import {
  decideDemoOnlyAccess,
  decideOwnerAccess,
  OwnerAuthError,
  parseOwnerToken,
  RateLimitError,
  redactActionSnapshot,
  redactSnapshot,
  resolveGateConfig,
  TokenBucket,
  type AccessInput,
  type GateConfig,
  type RedactableSnapshot,
} from "./owner-gate";

/**
 * Server wrapper for the Phase 0 owner gate (pure logic: owner-gate.ts).
 *
 * MUST keep the `.server` suffix and must only be dynamic-imported from
 * inside server-function handlers — awning.functions.ts is a dual
 * client/server module, and a static import here would ship getRequest
 * (AsyncLocalStorage) to the browser. Same rule as auth/isolation.server.ts.
 *
 * Env:
 *  - AWNING_OWNER_TOKEN  shared owner secret (>=16 chars, use
 *                        `openssl rand -hex 32`). Presented via
 *                        `x-awning-owner-token` header, `Authorization:
 *                        Bearer …`, or the `awning_owner` cookie.
 *  - AWNING_DEMO_MODE=1  judge demo. Without a token everything is open
 *                        (sandbox tenant only). With a token, demo-only
 *                        functions exist but still require the token.
 *  - Neither, non-production: implicit local demo (loud warning).
 *  - Neither, production/deployed: owner functions locked for everyone.
 */

let warnedFor: string | null = null;

function gateConfig(): GateConfig {
  const config = resolveGateConfig(process.env);
  if (config.warning && warnedFor !== config.warning) {
    warnedFor = config.warning;
    console.warn(`[awning owner-gate] ${config.warning}`);
  }
  return config;
}

/** Constant-time compare over SHA-256 digests (equal length by construction). */
function cryptoCompare(a: string, b: string): boolean {
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db);
}

function accessInput(): AccessInput {
  const request = getRequest();
  if (!request) {
    // No request context (build/SSR prerender): present no token, so token
    // mode denies and only an open demo allows. Never invent identity.
    return { presented: { token: null, via: null }, secFetchSite: null, compare: cryptoCompare };
  }
  return {
    presented: parseOwnerToken((name) => request.headers.get(name)),
    secFetchSite: request.headers.get("sec-fetch-site"),
    compare: cryptoCompare,
  };
}

function clientKey(): string {
  const request = getRequest();
  if (!request) return "no-request";
  // First X-Forwarded-For hop. Spoofable when there is no trusted proxy in
  // front — acceptable for a Phase 0 abuse brake, not for quotas/billing.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

// Abuse brakes (per client key, in-memory, single instance):
//  - failed owner auth: 10 burst, then ~10/min — token guessing brake.
//  - buyer ask: 30/min; buyer place-order: 10/min.
const authFailureBucket = new TokenBucket(10, 10 / 60);
const askBucket = new TokenBucket(30, 30 / 60);
const placeOrderBucket = new TokenBucket(10, 10 / 60);

function assertAllowed(decision: { allowed: boolean; reason: string }): void {
  if (decision.allowed) return;
  if (decision.reason === "bad-token" || decision.reason === "no-token") {
    if (!authFailureBucket.take(clientKey(), Date.now())) throw new RateLimitError();
  }
  throw new OwnerAuthError();
}

/** Throw unless this request may perform owner functions. */
export function requireOwner(): void {
  assertAllowed(decideOwnerAccess(gateConfig(), accessInput()));
}

/** Throw unless demo is enabled (and, if a token is set, presented). */
export function requireDemoOnly(): void {
  assertAllowed(decideDemoOnlyAccess(gateConfig(), accessInput()));
}

/** True when this request may see the full owner snapshot. Never throws. */
export function canSeeOwnerData(): boolean {
  return decideOwnerAccess(gateConfig(), accessInput()).allowed;
}

/** Full snapshot for owner/demo, public redacted snapshot otherwise. */
export function snapshotForCaller<T extends RedactableSnapshot>(snapshot: T): T {
  return canSeeOwnerData() ? snapshot : redactSnapshot(snapshot);
}

/** Same, for the snapshot embedded in a buyer Action result. */
export function actionForCaller<T extends { snapshot: RedactableSnapshot }>(action: T): T {
  return canSeeOwnerData() ? action : redactActionSnapshot(action);
}

/** Rate-limit a buyer function ("ask" | "place"). Throws RateLimitError. */
export function limitBuyer(kind: "ask" | "place"): void {
  const bucket = kind === "ask" ? askBucket : placeOrderBucket;
  if (!bucket.take(clientKey(), Date.now())) throw new RateLimitError();
}
