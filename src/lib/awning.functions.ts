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
 */

export const getShop = createServerFn({ method: "GET" }).handler(async () => {
  const { loadSnapshot } = await import("./shop.server");
  const { snapshotForCaller } = await import("./owner-gate.server");
  return snapshotForCaller(await loadSnapshot());
});

export const connectPayPal = createServerFn({ method: "POST" })
  .validator((data: SandboxCreds) => data)
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { connectSandbox } = await import("./shop.server");
    return connectSandbox({ clientId: data.clientId.trim(), secret: data.secret.trim() });
  });

export const disconnectPayPal = createServerFn({ method: "POST" }).handler(async () => {
  const { requireOwner } = await import("./owner-gate.server");
  requireOwner();
  const { disconnectSandbox } = await import("./shop.server");
  return disconnectSandbox();
});

export const saveShopRules = createServerFn({ method: "POST" })
  .validator((data: { text: string }) => data)
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { saveRules } = await import("./shop.server");
    return saveRules(data.text);
  });

export const saveProduct = createServerFn({ method: "POST" })
  .validator(
    (data: { id: string; name?: string; priceCents?: number; leadHours?: number; stock?: number; available?: boolean }) =>
      data,
  )
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { updateProduct } = await import("./shop.server");
    return updateProduct(data);
  });

export const commitBoard = createServerFn({ method: "POST" })
  .validator((data: { items: BoardItem[] }) => data)
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { commitReading } = await import("./shop.server");
    return commitReading(data.items);
  });

export const readBoard = createServerFn({ method: "POST" })
  .validator((data: { dataUrl: string }) => data)
  .handler(async ({ data }) => {
    // Owner-only: board reading spends the owner's vision-model budget.
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { readUploadedBoard } = await import("./shop.server");
    return readUploadedBoard(data.dataUrl);
  });

export const publishShop = createServerFn({ method: "POST" }).handler(async () => {
  const { requireOwner } = await import("./owner-gate.server");
  requireOwner();
  const { goLive } = await import("./shop.server");
  return goLive();
});

export const askShop = createServerFn({ method: "POST" })
  .validator((data: { query: string; agentName: string; useAlternatives?: boolean }) => {
    const buyer = buyerFields({ query: data.query, agentName: data.agentName });
    if (!buyer.ok) throw new Error(buyer.summary);
    return { query: buyer.query, agentName: buyer.agentName, useAlternatives: Boolean(data.useAlternatives) };
  })
  .handler(async ({ data }) => {
    const { actionForCaller, limitBuyer } = await import("./owner-gate.server");
    limitBuyer("ask");
    const { quoteShop } = await import("./shop.server");
    return actionForCaller(await quoteShop(data.query, data.agentName, data.useAlternatives));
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
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { captureShop } = await import("./shop.server");
    return captureShop(data.orderId);
  });

export const trackPickup = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { trackShop } = await import("./shop.server");
    return trackShop(data.orderId);
  });

export const refundPayment = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => z.object({ orderId: z.string().min(1).max(80) }).parse(data))
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { refundShop } = await import("./shop.server");
    return refundShop(data.orderId);
  });

export const approveOwnerStep = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => z.object({ orderId: z.string().min(1).max(80) }).parse(data))
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { approveOwner } = await import("./shop.server");
    return approveOwner(data.orderId);
  });

export const addGap = createServerFn({ method: "POST" })
  .validator(
    (data: { gapId: string; priceCents?: number; allergens?: string[]; shopSlug?: string }) => data,
  )
  .handler(async ({ data }) => {
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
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
    const { requireOwner } = await import("./owner-gate.server");
    requireOwner();
    const { askStudio } = await import("./shop.server");
    return askStudio(data.question);
  });
