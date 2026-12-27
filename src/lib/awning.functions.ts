import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";
import type { BoardItem } from "./diff";
import type { SandboxCreds } from "./paypal.server";
import { buyerFields } from "./untrusted";

/**
 * Authz (Phase 0 owner gate — see owner-gate.ts / owner-gate.server.ts):
 *  - Owner functions (PayPal connect/disconnect, rules, prices, board
 *    commit/read, publish, capture, pickup, refund, approve, add-gap,
 *    ledger) require the AWNING_OWNER_TOKEN, unless an open demo mode is
 *    running (AWNING_DEMO_MODE=1 without a token, or implicit local demo).
 *    Production with neither is locked for everyone.
 *  - Demo-only functions (restoreShop, runAttack) additionally require
 *    demo mode; with a token configured they still require the token.
 *  - Buyer functions (getShop, askShop, placeOrder) stay open and
 *    rate-limited, but anonymous callers get a redacted snapshot: no
 *    orders, PayPal IDs, cart signatures, gaps or agent stats.
 * The gate is dynamic-imported inside handlers: this is a dual
 * client/server module and owner-gate.server.ts must never ship to the
 * browser.
 *
 * Phase 5-A additions:
 * - Owner access also accepts a signed session cookie (infra/tenancy/
 *   session.ts) verified against DB revocation + shop_members on every
 *   call; owner role for owner functions, staff only for pickup tracking.
 *   Session issue is gated by the owner gate above. BLOCKER: no MFA
 *   provider credentials, so sessions are not MFA-backed.
 * - askShop persists waitlist consent (app/waitlist.ts) when the buyer
 *   supplies notifyContact + notifyConsent and the quote is incomplete.
 * - capture/refund/approve run syncOrderMoneyTrail (infra/money/
 *   persist.ts) so refund execution in app/owner.ts (other team) still
 *   gets its ledger/event/outbox trail, idempotently.
 * - Owner functions to mint/revoke/list scoped MCP API keys, issue/revoke
 *   sessions, and drain the outbox.
 */

const DEFAULT_SHOP_ID = "linden";

/** Owner gate OR verified DB-backed session (revocation + membership). */
async function requireOwnerAccess(
  options: { shopId?: string; staffAllowed?: boolean } = {},
): Promise<{ via: "owner-gate" | "session"; role?: string; userId?: string }> {
  const { requireOwner } = await import("./owner-gate.server");
  try {
    requireOwner();
    return { via: "owner-gate" };
  } catch (gateError) {
    if (!(gateError instanceof Error) || gateError.name !== "OwnerAuthError") throw gateError;
    const { getRequest } = await import("@tanstack/react-start/server");
    const { parseSessionCookie, resolveSessionSecret, verifySessionWithRevocation } =
      await import("@/infra/tenancy/session");
    const token = parseSessionCookie(getRequest()?.headers.get("cookie"));
    if (!token) throw gateError;
    const { getSql } = await import("./db");
    const result = await verifySessionWithRevocation(
      await getSql(), token, resolveSessionSecret(process.env),
      { expectedShopId: options.shopId ?? DEFAULT_SHOP_ID },
    );
    if (!result.ok) throw gateError;
    if (result.role !== "owner" && !options.staffAllowed) throw gateError;
    return { via: "session", role: result.role, userId: result.claims.sub };
  }
}

/** Idempotent ledger/event/outbox catch-up + outbox drain; never masks the action result. */
async function syncMoneyTrail<T extends { detail?: string }>(action: T, orderId: string): Promise<T> {
  try {
    const { getSql } = await import("./db");
    const sql = await getSql();
    const { syncOrderMoneyTrail } = await import("@/infra/money/persist");
    await syncOrderMoneyTrail(sql, DEFAULT_SHOP_ID, orderId);
    const { drainInternalOutbox } = await import("@/app/order-shared");
    await drainInternalOutbox(sql);
  } catch (error) {
    console.error("[awning] money trail sync failed", error instanceof Error ? error.message : error);
    action.detail = [action.detail, "money-trail-sync-failed"].filter(Boolean).join("; ");
  }
  return action;
}

export const getShop = createServerFn({ method: "GET" }).handler(async () => {
  const { loadSnapshot } = await import("./shop.server");
  const { snapshotForCaller } = await import("./owner-gate.server");
  const snapshot = await loadSnapshot();
  const { getShopPause } = await import("@/app/pause");
  snapshot.shop.pause = await getShopPause();
  return snapshotForCaller(snapshot);
});

export const connectPayPal = createServerFn({ method: "POST" })
  .validator((data: SandboxCreds) => data)
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { connectSandbox } = await import("./shop.server");
    return connectSandbox({ clientId: data.clientId.trim(), secret: data.secret.trim() });
  });

export const disconnectPayPal = createServerFn({ method: "POST" }).handler(async () => {
  await requireOwnerAccess();
  const { disconnectSandbox } = await import("./shop.server");
  return disconnectSandbox();
});

export const saveShopRules = createServerFn({ method: "POST" })
  .validator((data: { text: string }) => data)
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { saveRules } = await import("./shop.server");
    return saveRules(data.text);
  });

export const saveProduct = createServerFn({ method: "POST" })
  .validator(
    (data: { id: string; name?: string; priceCents?: number; leadHours?: number; stock?: number; available?: boolean }) =>
      data,
  )
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { updateProduct } = await import("./shop.server");
    return updateProduct(data);
  });

export const commitBoard = createServerFn({ method: "POST" })
  .validator((data: { items: BoardItem[] }) => data)
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { commitReading } = await import("./shop.server");
    return commitReading(data.items);
  });

export const readBoard = createServerFn({ method: "POST" })
  .validator((data: { dataUrl: string }) => data)
  .handler(async ({ data }) => {
    // Owner-only: board reading spends the owner's vision-model budget.
    await requireOwnerAccess();
    const { readUploadedBoard } = await import("./shop.server");
    return readUploadedBoard(data.dataUrl);
  });

export const publishShop = createServerFn({ method: "POST" }).handler(async () => {
  await requireOwnerAccess();
  const { goLive } = await import("./shop.server");
  return goLive();
});

export const askShop = createServerFn({ method: "POST" })
  .validator((data: { query: string; agentName: string; useAlternatives?: boolean; notifyContact?: string; notifyConsent?: boolean }) => {
    const buyer = buyerFields({ query: data.query, agentName: data.agentName });
    if (!buyer.ok) throw new Error(buyer.summary);
    return { query: buyer.query, agentName: buyer.agentName, useAlternatives: Boolean(data.useAlternatives),
      notifyContact: data.notifyContact?.slice(0, 120), notifyConsent: data.notifyConsent === true };
  })
  .handler(async ({ data }) => {
    const { actionForCaller, limitBuyer } = await import("./owner-gate.server");
    limitBuyer("ask");
    const { quoteShop } = await import("./shop.server");
    const action = await quoteShop(data.query, data.agentName, data.useAlternatives);
    let waitlist: { gapKey: string; waitlisted: boolean; created: boolean; reason?: string } | null = null;
    if (data.notifyContact && data.notifyConsent && action.quote?.status !== "READY") {
      const { getSql } = await import("./db");
      const { loadSnapshot } = await import("./shop.server");
      await loadSnapshot(); // ensure shop row exists for FK
      const { recordWaitlistAsk } = await import("@/app/waitlist");
      waitlist = await recordWaitlistAsk(await getSql(), {
        shopId: DEFAULT_SHOP_ID, query: data.query,
        contact: data.notifyContact, consent: true, channel: "web",
      });
    }
    return { ...actionForCaller(action), waitlist };
  });

export const placeOrder = createServerFn({ method: "POST" })
  .validator((data: { query: string; agentName: string; notes?: string; useAlternatives?: boolean; idempotencyKey?: string }) => {
    const buyer = buyerFields(data);
    if (!buyer.ok) throw new Error(buyer.summary);
    return {
      query: buyer.query,
      agentName: buyer.agentName,
      notes: buyer.notes,
      useAlternatives: Boolean(data.useAlternatives),
      idempotencyKey: data.idempotencyKey,
    };
  })
  .handler(async ({ data }) => {
    const { actionForCaller, limitBuyer } = await import("./owner-gate.server");
    limitBuyer("place");
    const { placeShop } = await import("./shop.server");
    return actionForCaller(await placeShop(data));
  });

export const capturePayment = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    // Owner-gated in Phase 0: there is no buyer identity/order-access token
    // yet, so an anonymous capture endpoint would let anyone capture any
    // order they can guess. Buyer-triggered capture returns with signed
    // per-order access tokens (see plan Phase 0/2).
    await requireOwnerAccess();
    const { captureShop } = await import("./shop.server");
    return syncMoneyTrail(await captureShop(data.orderId), data.orderId);
  });

export const trackPickup = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    await requireOwnerAccess({ staffAllowed: true });
    const { trackShop } = await import("./shop.server");
    return trackShop(data.orderId);
  });

export const refundPayment = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => z.object({ orderId: z.string().min(1).max(80) }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { refundShop } = await import("./shop.server");
    return syncMoneyTrail(await refundShop(data.orderId), data.orderId);
  });

export const approveOwnerStep = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => z.object({ orderId: z.string().min(1).max(80) }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { approveOwner } = await import("./shop.server");
    return syncMoneyTrail(await approveOwner(data.orderId), data.orderId);
  });

export const addGap = createServerFn({ method: "POST" })
  .validator(
    (data: { gapId: string; priceCents?: number; allergens?: string[]; shopSlug?: string }) => data,
  )
  .handler(async ({ data }) => {
    await requireOwnerAccess({ shopId: data.shopSlug ?? DEFAULT_SHOP_ID });
    const { addFromGap } = await import("./shop.server");
    if (data.priceCents != null && data.allergens != null) {
      return addFromGap(data.gapId, {
        priceCents: data.priceCents,
        allergens: data.allergens,
        shopSlug: data.shopSlug,
      });
    }
    // Tokenless judge demo only: pass EXPLICIT demo values so the judge
    // flow (addGap with gapId alone) keeps working without the core
    // inventing a price/allergens. A real owner (token configured) must
    // supply both — addFromGap then returns needs_owner_input.
    // Integrator/UX: collect price+allergens in shop.tsx gap row and
    // always send them; then this demo branch can go.
    const { resolveGateConfig } = await import("./owner-gate");
    const mode = resolveGateConfig(process.env).mode;
    if (mode === "demo-explicit" || mode === "demo-implicit") {
      return addFromGap(data.gapId, {
        priceCents: 450,
        allergens: ["egg", "dairy"],
        detail: "Demo item added from an agent question (demo price/allergens).",
        shopSlug: data.shopSlug,
      });
    }
    return addFromGap(data.gapId, { shopSlug: data.shopSlug });
  });

export const runAttack = createServerFn({ method: "POST" })
  .validator((data: { agentName: string }) => data)
  .handler(async ({ data }) => {
    const { requireDemoOnly } = await import("./owner-gate.server");
    requireDemoOnly();
    const { simulateAttack } = await import("./shop.server");
    return simulateAttack(data.agentName || "rogue");
  });

export const restoreShop = createServerFn({ method: "POST" }).handler(async () => {
  const { requireDemoOnly } = await import("./owner-gate.server");
  requireDemoOnly();
  const { restoreSample } = await import("./shop.server");
  return restoreSample();
});

export const askLedger = createServerFn({ method: "POST" })
  .validator((data: { question: string }) => data)
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { askStudio } = await import("./shop.server");
    return askStudio(data.question);
  });

/* ---- Phase 5-A owner/buyer functions: keys, sessions, outbox, waitlist ---- */

export const mintMcpApiKey = createServerFn({ method: "POST" })
  .validator((data: { name: string; scopes: string[]; expiresAt?: string }) =>
    z.object({
      name: z.string().min(1).max(80),
      scopes: z.array(z.enum(["browse", "quote", "order"])).min(1),
      expiresAt: z.string().datetime().optional(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { loadSnapshot } = await import("./shop.server");
    await loadSnapshot(); // ensure shop row exists for FK
    const { getSql } = await import("./db");
    const { DbApiKeyStore, generateApiKey } = await import("@/infra/tenancy/api-keys");
    const generated = generateApiKey({
      id: crypto.randomUUID(), shopId: DEFAULT_SHOP_ID, name: data.name,
      scopes: data.scopes, expiresAt: data.expiresAt ?? null,
    });
    await new DbApiKeyStore(await getSql()).put(generated.record);
    const { keyHash: _hash, ...record } = generated.record;
    // Plaintext returned exactly once; only its sha256 is stored.
    return { ok: true, plaintext: generated.plaintext, record };
  });

export const revokeMcpApiKey = createServerFn({ method: "POST" })
  .validator((data: { prefix: string }) => z.object({ prefix: z.string().min(1).max(40) }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { getSql } = await import("./db");
    const { DbApiKeyStore, revokeApiKey } = await import("@/infra/tenancy/api-keys");
    const store = new DbApiKeyStore(await getSql());
    const record = await store.findByPrefix(data.prefix);
    if (!record || record.shopId !== DEFAULT_SHOP_ID) return { ok: false, summary: "No such key for this shop." };
    await store.update(revokeApiKey(record));
    return { ok: true, summary: `Key ${data.prefix} revoked.` };
  });

export const listMcpApiKeys = createServerFn({ method: "GET" }).handler(async () => {
  await requireOwnerAccess();
  const { getSql } = await import("./db");
  const { DbApiKeyStore } = await import("@/infra/tenancy/api-keys");
  const records = await new DbApiKeyStore(await getSql()).listForShop(DEFAULT_SHOP_ID);
  return { ok: true, keys: records.map(({ keyHash: _hash, ...record }) => record) };
});

export const issueOwnerSession = createServerFn({ method: "POST" })
  .validator((data: { userId: string; role?: "owner" | "staff" }) =>
    z.object({ userId: z.string().min(1).max(120), role: z.enum(["owner", "staff"]).optional() }).parse(data))
  .handler(async ({ data }) => {
    // Gated by the owner gate/session. BLOCKER: no MFA provider
    // credentials, so this is not an MFA-backed login; it mints a
    // revocable per-user session from an already-authorized request.
    await requireOwnerAccess();
    const { issueSession, resolveSessionSecret, upsertShopMember, SESSION_COOKIE, DEFAULT_SESSION_TTL_SECONDS } =
      await import("@/infra/tenancy/session");
    const secret = resolveSessionSecret(process.env);
    if (!secret) {
      throw new Error("Sessions disabled: set AWNING_SESSION_SECRET (or AWNING_SIGNING_KEY) to at least 16 characters.");
    }
    const { loadSnapshot } = await import("./shop.server");
    await loadSnapshot();
    const { getSql } = await import("./db");
    const role = data.role ?? "owner";
    await upsertShopMember(await getSql(), DEFAULT_SHOP_ID, data.userId, role, "owner-gate");
    const token = issueSession({ userId: data.userId, shopId: DEFAULT_SHOP_ID, role }, secret);
    const { setCookie } = await import("@tanstack/react-start/server");
    setCookie(SESSION_COOKIE, token, {
      path: "/", httpOnly: true, sameSite: "lax",
      secure: process.env.NODE_ENV === "production", maxAge: DEFAULT_SESSION_TTL_SECONDS,
    });
    return { ok: true, userId: data.userId, role, shopId: DEFAULT_SHOP_ID };
  });

export const revokeMySession = createServerFn({ method: "POST" }).handler(async () => {
  const { getRequest, setCookie } = await import("@tanstack/react-start/server");
  const { parseSessionCookie, resolveSessionSecret, verifySession, revokeSession, SESSION_COOKIE } =
    await import("@/infra/tenancy/session");
  const token = parseSessionCookie(getRequest()?.headers.get("cookie"));
  if (!token) return { ok: false, summary: "No session cookie presented." };
  const verified = verifySession(token, resolveSessionSecret(process.env));
  if (!verified.ok) return { ok: false, summary: `Session not valid (${verified.reason}).` };
  const { getSql } = await import("./db");
  await revokeSession(await getSql(), verified.claims, "revoked-by-holder");
  setCookie(SESSION_COOKIE, "", { path: "/", httpOnly: true, sameSite: "lax", maxAge: 0 });
  return { ok: true, summary: "Session revoked." };
});

export const drainOutboxNow = createServerFn({ method: "POST" }).handler(async () => {
  await requireOwnerAccess();
  const { getSql } = await import("./db");
  const { drainOutboxDb, BlockedDelivery } = await import("@/infra/money/outbox");
  const result = await drainOutboxDb(await getSql(), async (row) => {
    if (row.kind === "waitlist.notify") {
      throw new BlockedDelivery(
        "no WhatsApp/email credentials and waitlist contact is hash-only (no envelope-encryption key)",
      );
    }
    console.info("[awning outbox]", row.kind, row.id);
  }, { limit: 100 });
  return { ok: true, ...result };
});

export const optOutWaitlistContact = createServerFn({ method: "POST" })
  .validator((data: { contact: string }) => z.object({ contact: z.string().min(3).max(120) }).parse(data))
  .handler(async ({ data }) => {
    const { limitBuyer } = await import("./owner-gate.server");
    limitBuyer("ask");
    const { getSql } = await import("./db");
    const { optOutWaitlist } = await import("@/app/waitlist");
    const updated = await optOutWaitlist(await getSql(), DEFAULT_SHOP_ID, data.contact);
    return { ok: true, updated, summary: "You will not be contacted about board additions." };
  });

/* ---- Phase 5-C owner backends: decline/edit, pause, allergens, attention, partial refunds ---- */

export const declineOwnerStep = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; reason?: string }) =>
    z.object({ orderId: z.string().min(1).max(80), reason: z.string().max(280).optional() }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { declineOwner } = await import("@/app/approvals");
    return syncMoneyTrail(await declineOwner(data), data.orderId);
  });

export const editOwnerApprovalStep = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; lines?: { sku: string; qty: number }[]; pickupAt?: string }) =>
    z.object({
      orderId: z.string().min(1).max(80),
      lines: z.array(z.object({ sku: z.string().min(1).max(40), qty: z.number().int().min(0).max(999) })).max(50).optional(),
      pickupAt: z.string().datetime().optional(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { editOwnerApproval } = await import("@/app/approvals");
    return editOwnerApproval(data);
  });

export const pauseShopOrders = createServerFn({ method: "POST" })
  .validator((data: { durationMinutes?: number; until?: string; reason?: string }) =>
    z.object({
      durationMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
      until: z.string().datetime().optional(),
      reason: z.string().max(280).optional(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { pauseShop } = await import("@/app/pause");
    return pauseShop(data);
  });

export const resumeShopOrders = createServerFn({ method: "POST" }).handler(async () => {
  await requireOwnerAccess();
  const { resumeShop } = await import("@/app/pause");
  return resumeShop();
});

export const saveProductAllergens = createServerFn({ method: "POST" })
  .validator((data: { id: string; allergens: string[]; confirmed: boolean }) =>
    z.object({
      id: z.string().min(1).max(80),
      allergens: z.array(z.string().min(1).max(40)).max(14),
      confirmed: z.boolean(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { updateProductAllergens } = await import("@/app/catalog");
    return updateProductAllergens(data);
  });

export const listAttention = createServerFn({ method: "GET" }).handler(async () => {
  await requireOwnerAccess();
  const { listNeedsAttention } = await import("@/app/attention");
  return listNeedsAttention();
});

export const retryAttention = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => z.object({ orderId: z.string().min(1).max(80) }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { retryNeedsAttention } = await import("@/app/attention");
    return syncMoneyTrail(await retryNeedsAttention(data.orderId), data.orderId);
  });

export const resolveAttention = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; toStatus: string; note: string; confirmed: boolean }) =>
    z.object({
      orderId: z.string().min(1).max(80),
      toStatus: z.string().min(1).max(40),
      note: z.string().min(1).max(500),
      confirmed: z.boolean(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { resolveNeedsAttention } = await import("@/app/attention");
    return resolveNeedsAttention(data as Parameters<typeof resolveNeedsAttention>[0]);
  });

export const proposePartialRefundStep = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; amountCents?: number }) =>
    z.object({
      orderId: z.string().min(1).max(80),
      amountCents: z.number().int().positive().max(1_000_000).optional(),
    }).parse(data))
  .handler(async ({ data }) => {
    await requireOwnerAccess();
    const { proposePartialRefund } = await import("@/app/refunds");
    return proposePartialRefund(data);
  });
