import { getSql, type Sql } from "@/lib/db";
import {
  idempotencyDecision,
  idempotencyRequestHash,
  paypalRequestIdFor,
  resolveIdempotencyKey,
  stockShortfalls,
} from "@/lib/money-core";
import {
  approvalUrl,
  createCheckout,
  getSandboxCreds,
  readCheckout,
  sandboxMode,
} from "@/lib/paypal.server";
import { isOwnerLimit } from "@/lib/rules";
import { pickupFrom } from "@/lib/match";
import { verifyBody } from "@/lib/sign";
import { totalsMatch } from "@/lib/paypal-id";
import { buyerFields } from "@/lib/untrusted";
import { findByIdempotencyKey, loadSnapshot, logEvent, recentCount } from "@/infra/db/shop-repo";
import { insertOrderWithTrail } from "@/infra/money/persist";
import { authorizeLive, encodePolicyReasons, type LivePolicyDecision } from "@/infra/money/policy-live";
import { drainInternalOutbox } from "./order-shared";
import { quoteOf, resolve } from "./resolve";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/** Place-order use case incl. idempotency dedupe (extracted). */

async function duplicateAction(
  sql: Sql,
  shop: string,
  key: string,
  requestHash: string,
): Promise<Action | null> {
  const existing = await findByIdempotencyKey(sql, shop, key);
  if (!existing) return null;
  const decision = idempotencyDecision(
    {
      requestHash: existing.idempotency_request_hash
        ? String(existing.idempotency_request_hash)
        : null,
    },
    requestHash,
  );
  const orderId = String(existing.id);
  if (decision.action === "conflict") {
    return {
      ok: false,
      summary:
        "That idempotency_key was already used for a different order. Use a new key for a new order.",
      snapshot: await loadSnapshot(shop),
      orderId,
      idempotencyKey: key,
      duplicate: true,
    };
  }
  let approveUrl: string | null = null;
  const creds = getSandboxCreds();
  if (
    existing.status === "awaiting_approval" &&
    existing.mode === "live" &&
    creds &&
    existing.paypal_order_id
  ) {
    const current = await readCheckout(creds, String(existing.paypal_order_id));
    if (current.ok) approveUrl = approvalUrl(current.body);
  }
  const status = String(existing.status);
  return {
    ok: status !== "blocked" && status !== "needs_attention",
    summary: `Already placed with that idempotency_key. Returning the original order (${status}); no second PayPal order was created.`,
    snapshot: await loadSnapshot(shop),
    orderId,
    idempotencyKey: key,
    duplicate: true,
    approveUrl,
  };
}

/**
 * Run an order INSERT; if a concurrent retry with the same idempotency key
 * won the UNIQUE(shop_id, idempotency_key) race, return that original order
 * instead of surfacing a constraint error. (The PayPal side is already
 * deduped by the stable PayPal-Request-Id.)
 */
async function insertOrDuplicate(
  sql: Sql,
  shop: string,
  key: string,
  requestHash: string,
  insert: () => Promise<void>,
): Promise<Action | null> {
  try {
    await insert();
    return null;
  } catch (error) {
    const duplicate = await duplicateAction(sql, shop, key, requestHash);
    if (duplicate) return duplicate;
    throw error;
  }
}

/**
 * Policy v2 decision for this placement (live authorize path, see
 * infra/money/policy-live.ts). Falls back to a synthesized reason from the
 * legacy decision when policy v2 allows but legacy blocked, so the stored
 * machine+human reasons always explain the outcome.
 */
async function policyDecisionFor(
  sql: Sql, shop: string,
  input: { lines: Parameters<typeof authorizeLive>[0]["lines"]; notes?: string; query: string;
    intent: { maxCents: number | null; nutFree: boolean };
    legacy: { ok: boolean; ruleId?: string; reason?: string } | null },
): Promise<LivePolicyDecision> {
  const snapshot = await loadSnapshot(shop);
  const decision = authorizeLive({
    shopId: shop,
    rules: snapshot.shop.rules,
    lines: input.lines,
    products: snapshot.products,
    notes: input.notes,
    pickupAt: pickupFrom(input.query, new Date()),
    recentOrders: await recentCount(sql, shop),
    intent: input.intent,
  });
  if (decision.ok && input.legacy && !input.legacy.ok) {
    const reasons = [{
      code: input.legacy.ruleId ?? "blocked",
      human: input.legacy.reason ?? "Blocked by shop rules.",
      ruleVersion: decision.policyVersion,
    }];
    return { ...decision, ok: false, ruleId: reasons[0].code, reason: reasons[0].human, reasons };
  }
  return decision;
}

export async function placeShop(input: {
  query: string;
  agentName: string;
  notes?: string;
  useAlternatives?: boolean;
  /**
   * Client idempotency key: reuse the same key on every retry of the same
   * logical order and the original order is returned, with no second
   * PayPal order. When omitted, the server generates a key and returns it
   * in the Action (demo/UI callers keep working), but a retry that does
   * not present that key cannot be deduped.
   */
  idempotencyKey?: string;
  shopSlug?: string;
}): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const { assertAcceptingOrders } = await import("./pause");
  const accepting = await assertAcceptingOrders(shop);
  if (!accepting.ok) return { ok: false, summary: accepting.summary, snapshot: await loadSnapshot(shop), pause: accepting.pause };
  log("info", "order.place.start", { shop, agent: input.agentName });
  const buyer = buyerFields({ query: input.query, notes: input.notes, agentName: input.agentName });
  if (!buyer.ok) return { ok: false, summary: buyer.summary, snapshot: await loadSnapshot(shop) };
  let idempotencyKey: string;
  try {
    idempotencyKey = resolveIdempotencyKey(input.idempotencyKey).key;
  } catch (error) {
    return {
      ok: false,
      summary: error instanceof Error ? error.message : "Invalid idempotency_key.",
      snapshot: await loadSnapshot(shop),
    };
  }
  const requestHash = idempotencyRequestHash({
    query: buyer.query,
    notes: buyer.notes,
    useAlternatives: input.useAlternatives,
  });
  const sql = await getSql();
  const duplicate = await duplicateAction(sql, shop, idempotencyKey, requestHash);
  if (duplicate) return duplicate;
  const resolved = await resolve(buyer.query, Boolean(input.useAlternatives), false, shop);
  const totalCents = resolved.lines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
  if (resolved.lines.length > 0 && !totalsMatch(resolved.lines, totalCents)) {
    return {
      ok: false,
      summary: "Order total does not match quantity × price.",
      snapshot: await loadSnapshot(shop),
      quote: quoteOf(resolved),
    };
  }
  if (resolved.decision && !resolved.decision.ok && resolved.lines.length) {
    const rules = (await loadSnapshot(shop)).shop.rules;
    if (isOwnerLimit(resolved.decision, rules)) {
      const ruleId = resolved.decision.ruleId;
      const orderId = crypto.randomUUID();
      const pickupAt = pickupFrom(buyer.query, new Date())?.toISOString() ?? null;
      const policy = await policyDecisionFor(sql, shop, {
        lines: resolved.lines, notes: buyer.notes, query: buyer.query,
        intent: resolved.intent, legacy: resolved.decision,
      });
      const raced = await insertOrDuplicate(sql, shop, idempotencyKey, requestHash, async () => {
        await insertOrderWithTrail(sql, {
          id: orderId, shopId: shop, status: "owner_review", totalCents, currency: "EUR",
          linesJson: JSON.stringify(resolved.lines), notes: buyer.notes,
          intentJson: JSON.stringify({ ...resolved.intent, pickupAt }), cartSignature: null,
          paypalOrderId: null, mode: sandboxMode(), blockedRule: ruleId,
          agentName: buyer.agentName, idempotencyKey, idempotencyRequestHash: requestHash,
          policyVersion: policy.policyVersion, policyReasonsJson: JSON.stringify(policy.reasons),
        }, {
          event: { actor: "agent", kind: "owner_review", toState: "owner_review",
            reason: encodePolicyReasons(policy.reasons), idempotencyKey },
          outbox: { kind: "order.owner_review",
            payload: { orderId, totalCents, reasons: policy.reasons } },
        });
      });
      if (raced) return raced;
      await logEvent(sql, shop, buyer.agentName, "owner_review", buyer.wrappedQuery);
      return {
        ok: true,
        summary: "Over the limit. The owner approves it before PayPal is called.",
        detail: encodePolicyReasons(policy.reasons),
        snapshot: await loadSnapshot(shop),
        quote: quoteOf(resolved),
        orderId,
        idempotencyKey,
      };
    }
  }
  if (!resolved.cart || !resolved.decision?.ok) {
    if (resolved.decision && !resolved.decision.ok && resolved.lines.length) {
      const ruleId = resolved.decision.ruleId;
      const total = resolved.lines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
      const id = crypto.randomUUID();
      const policy = await policyDecisionFor(sql, shop, {
        lines: resolved.lines, notes: buyer.notes, query: buyer.query,
        intent: resolved.intent, legacy: resolved.decision,
      });
      const raced = await insertOrDuplicate(sql, shop, idempotencyKey, requestHash, async () => {
        await insertOrderWithTrail(sql, {
          id, shopId: shop, status: "blocked", totalCents: total, currency: "EUR",
          linesJson: JSON.stringify(resolved.lines), notes: buyer.notes,
          intentJson: JSON.stringify(resolved.intent), cartSignature: null,
          paypalOrderId: null, mode: sandboxMode(), blockedRule: ruleId,
          agentName: buyer.agentName, idempotencyKey, idempotencyRequestHash: requestHash,
          policyVersion: policy.policyVersion, policyReasonsJson: JSON.stringify(policy.reasons),
        }, {
          event: { actor: "agent", kind: "blocked", toState: "blocked",
            reason: encodePolicyReasons(policy.reasons), idempotencyKey },
          outbox: { kind: "order.blocked",
            payload: { orderId: id, totalCents: total, reasons: policy.reasons } },
        });
      });
      if (raced) return raced;
      await logEvent(sql, shop, buyer.agentName, "blocked", resolved.decision.reason);
    }
    return {
      ok: false,
      summary: resolved.answer,
      snapshot: await loadSnapshot(shop),
      quote: quoteOf(resolved),
      idempotencyKey,
    };
  }

  // Policy v2 is the live authorize path: re-authorize the resolved cart
  // (max qty, spend cap, nut-free, lead time, no-discounts incl. notes,
  // rate, stock/availability) immediately before money moves. The quote
  // path (resolve.ts) still runs legacy authorize(); a block here wins.
  const policy = await policyDecisionFor(sql, shop, {
    lines: resolved.lines, notes: buyer.notes, query: buyer.query,
    intent: resolved.intent, legacy: resolved.decision,
  });
  if (!policy.ok) {
    const id = crypto.randomUUID();
    const raced = await insertOrDuplicate(sql, shop, idempotencyKey, requestHash, async () => {
      await insertOrderWithTrail(sql, {
        id, shopId: shop, status: "blocked", totalCents: resolved.cart!.totalCents, currency: "EUR",
        linesJson: JSON.stringify(resolved.cart!.lines), notes: buyer.notes,
        intentJson: JSON.stringify(resolved.intent), cartSignature: null,
        paypalOrderId: null, mode: sandboxMode(), blockedRule: policy.ruleId,
        agentName: buyer.agentName, idempotencyKey, idempotencyRequestHash: requestHash,
        policyVersion: policy.policyVersion, policyReasonsJson: JSON.stringify(policy.reasons),
      }, {
        event: { actor: "agent", kind: "blocked", toState: "blocked",
          reason: encodePolicyReasons(policy.reasons), idempotencyKey },
        outbox: { kind: "order.blocked",
          payload: { orderId: id, totalCents: resolved.cart!.totalCents, reasons: policy.reasons } },
      });
    });
    if (raced) return raced;
    await logEvent(sql, shop, buyer.agentName, "blocked", policy.reason);
    return {
      ok: false,
      summary: policy.reason,
      detail: encodePolicyReasons(policy.reasons),
      snapshot: await loadSnapshot(shop),
      quote: quoteOf(resolved),
      idempotencyKey,
    };
  }

  // Verify the signed cart/intent before money moves. Today both are minted
  // server-side in resolve(), so this also guards the day a client-supplied
  // signed quote is accepted as input (deferred); a bad signature fails
  // closed here rather than reaching PayPal.
  const cartBody = {
    currency: resolved.cart.currency,
    lines: resolved.cart.lines,
    totalCents: resolved.cart.totalCents,
    signedAt: resolved.cart.signedAt,
  };
  const intentBody = {
    text: resolved.intent.text,
    maxCents: resolved.intent.maxCents,
    nutFree: resolved.intent.nutFree,
    signedAt: resolved.intent.signedAt,
  };
  if (
    !verifyBody(cartBody, resolved.cart.signature) ||
    !verifyBody(intentBody, resolved.intent.signature)
  ) {
    return {
      ok: false,
      summary: "Cart signature did not verify. Nothing was placed.",
      snapshot: await loadSnapshot(shop),
      quote: quoteOf(resolved),
      idempotencyKey,
    };
  }

  // Placement-time oversell check (friendly refusal). The hard guard is the
  // guarded stock UPDATE at capture; see decrementStock.
  const stockBySku = new Map(
    (await loadSnapshot(shop)).products.map((product) => [product.sku, product.stock]),
  );
  const shortfalls = stockShortfalls(resolved.cart.lines, stockBySku);
  if (shortfalls.length > 0) {
    const detail = shortfalls
      .map((row) => `${row.sku}: asked ${row.requested}, ${row.available} left`)
      .join("; ");
    return {
      ok: false,
      summary: `Not enough stock. ${detail}.`,
      snapshot: await loadSnapshot(shop),
      quote: quoteOf(resolved),
      idempotencyKey,
    };
  }

  const orderId = crypto.randomUUID();
  const creds = getSandboxCreds();
  let paypalOrderId = `REPLAY-${orderId.slice(0, 8).toUpperCase()}`;
  let approve: string | null = null;
  const mode = creds ? "live" : "replay";
  if (creds) {
    const created = await createCheckout({
      creds,
      orderId,
      lines: resolved.cart.lines,
      totalCents: resolved.cart.totalCents,
      // Stable across retries/restarts/fallback: PayPal dedupes on this id,
      // so a retried place_order cannot create a second PayPal order.
      requestId: paypalRequestIdFor(shop, idempotencyKey, "create_order"),
    });
    if (!created.ok || !created.body.id) {
      return {
        ok: false,
        summary: created.ok ? "PayPal did not return an order id." : created.summary,
        snapshot: await loadSnapshot(shop),
        quote: quoteOf(resolved),
        idempotencyKey,
      };
    }
    paypalOrderId = created.body.id;
    approve = approvalUrl(created.body);
  }

  const raced = await insertOrDuplicate(sql, shop, idempotencyKey, requestHash, async () => {
    await insertOrderWithTrail(sql, {
      id: orderId, shopId: shop, status: "awaiting_approval",
      totalCents: resolved.cart!.totalCents, currency: "EUR",
      linesJson: JSON.stringify(resolved.cart!.lines), notes: buyer.notes,
      intentJson: JSON.stringify(resolved.intent), cartSignature: resolved.cart!.signature,
      paypalOrderId, mode, blockedRule: null,
      agentName: buyer.agentName, idempotencyKey, idempotencyRequestHash: requestHash,
      policyVersion: policy.policyVersion, policyReasonsJson: JSON.stringify(policy.reasons),
    }, {
      event: { actor: "agent", kind: "placed", toState: "awaiting_approval",
        reason: `policy_v${policy.policyVersion}:allowed`, idempotencyKey },
      outbox: { kind: "order.placed",
        payload: { orderId, totalCents: resolved.cart!.totalCents, currency: "EUR", mode, paypalOrderId } },
    });
  });
  if (raced) return raced;
  await drainInternalOutbox(sql);

  const summary =
    mode === "live"
      ? "PayPal order created. The buyer still has to approve it."
      : "Replay order created. Capture stays on this side of PayPal until sandbox keys are connected.";
  return {
    ok: true,
    summary,
    snapshot: await loadSnapshot(shop),
    quote: quoteOf(resolved),
    orderId,
    idempotencyKey,
    approveUrl: approve,
  };
}
