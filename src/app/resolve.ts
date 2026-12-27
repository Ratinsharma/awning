import { getSql } from "@/lib/db";
import { clauses, effectiveSpendCapCents, matchClause, pickupFrom, qtyIn, wantsNutFree } from "@/lib/match";
import { authorize, type CartLine, type Decision } from "@/lib/rules";
import { signBody } from "@/lib/sign";
import { buyerFields } from "@/lib/untrusted";
import { money } from "@/lib/paypal.server";
import { loadSnapshot, logEvent, logGap, recentCount } from "@/infra/db/shop-repo";
import {
  resolveShopSlug,
  type Action,
  type ProductRow,
  type QuoteBody,
  type Resolution,
  type SignedCart,
  type ValidationIssue,
} from "./types";

/** Buyer ask/quote resolution (extracted from shop.server.ts). */

function drinkAlternative(clause: string, products: ProductRow[]): ProductRow | null {
  if (/gluten-free|gluten free/.test(clause.toLowerCase())) return null;
  if (!/flat white|oat|coffee|latte|cappuccino|milk/.test(clause.toLowerCase())) return null;
  return products.find((product) => product.available && /tea/i.test(product.name)) ?? null;
}

function issueFor(clause: string, alt: ProductRow | null): ValidationIssue {
  return {
    code: "ITEM_NOT_ON_BOARD",
    type: "INVENTORY_ISSUE",
    message: `${clause} is not on the board`,
    userMessage: `We don't sell ${clause.replace(/^a\s+/i, "")} yet.`,
    resolutionOptions: alt
      ? [
          {
            action: "SUGGEST_ALTERNATIVE",
            label: `Offer ${alt.name}`,
            metadata: { sku: alt.sku, priority: "high" },
          },
        ]
      : [{ action: "REMOVE_ITEM", label: "Leave it off the cart", metadata: { priority: "low" } }],
  };
}

function buildIntent(query: string): QuoteBody["intent"] {
  // Server-verified mandate cap (operator-configured today; per-buyer
  // mandate tokens are the Phase 4 adapter). Buyer text can only lower it.
  const mandate = Number(process.env.AWNING_MANDATE_CAP_CENTS);
  const intent = {
    text: query,
    maxCents: effectiveSpendCapCents(query, Number.isFinite(mandate) && mandate > 0 ? mandate : null) ?? null,
    nutFree: wantsNutFree(query),
    signedAt: new Date().toISOString(),
  };
  return { ...intent, signature: signBody(intent) };
}

export async function resolve(
  query: string,
  useAlternatives: boolean,
  recordGaps: boolean,
  shop: string,
): Promise<Resolution> {
  const snapshot = await loadSnapshot(shop);
  const intent = buildIntent(query);
  const now = new Date();
  const pickupAt = pickupFrom(query, now);
  const issues: ValidationIssue[] = [];
  const lines: CartLine[] = [];
  const notes: string[] = [];

  for (const clause of clauses(query)) {
    const found = matchClause(clause, snapshot.products);
    if (!found) {
      const alt = drinkAlternative(clause, snapshot.products);
      if (useAlternatives && alt) {
        lines.push(toLine(alt, 1));
        notes.push(`${clause.trim()} isn't on the board. Offering ${alt.name} instead.`);
        continue;
      }
      issues.push(issueFor(clause, alt));
      if (recordGaps) {
        const sql = await getSql();
        await logGap(sql, shop, clause.replace(/^a\s+/i, ""));
      }
      continue;
    }
    if (!found.available) {
      issues.push({
        code: "INVENTORY_ISSUE",
        type: "INVENTORY_ISSUE",
        message: `${found.name} is sold out`,
        userMessage: `${found.name} is crossed off the board.`,
        variantId: found.sku,
        resolutionOptions: [
          {
            action: "WAIT_FOR_RESTOCK",
            label: "Wait until it's back",
            metadata: { sku: found.sku },
          },
          { action: "REMOVE_ITEM", label: "Remove it", metadata: { sku: found.sku } },
        ],
      });
      continue;
    }
    lines.push(toLine(found, qtyIn(clause)));
  }

  let decision: Decision | null = null;
  let cart: SignedCart | null = null;
  if (issues.length === 0 && lines.length > 0) {
    decision = authorize({
      rules: snapshot.shop.rules,
      lines,
      now,
      pickupAt,
      intent: { maxCents: intent.maxCents ?? undefined, nutFree: intent.nutFree },
      recentOrders: await recentCount(await getSql(), shop),
    });
    if (!decision.ok) {
      issues.push({
        code: "BUSINESS_RULE",
        type: "BUSINESS_RULE",
        message: decision.reason,
        userMessage: decision.reason,
        resolutionOptions: [
          { action: "MODIFY_CART", label: "Change the order", metadata: { rule: decision.ruleId } },
        ],
      });
    } else {
      const publicLines = lines.map(({ sku, name, qty, unitCents }) => ({
        sku,
        name,
        qty,
        unitCents,
      }));
      const totalCents = publicLines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
      const signedAt = new Date().toISOString();
      const body = { currency: "EUR" as const, lines: publicLines, totalCents };
      cart = { ...body, signature: signBody({ ...body, signedAt }), signedAt };
    }
  }

  const answer = [
    ...notes,
    cart ? `Cart signed for ${money(cart.totalCents)} EUR.` : null,
    issues.length && !cart ? issues.map((issue) => issue.userMessage).join(" ") : null,
  ]
    .filter(Boolean)
    .join(" ");

  return { issues, lines, answer: answer || "Nothing matched the board.", decision, cart, intent };
}

export function toLine(product: ProductRow, qty: number): CartLine {
  return {
    sku: product.sku,
    name: product.name,
    qty,
    unitCents: product.priceCents,
    allergens: product.allergens,
    leadHours: product.leadHours,
  };
}

export function quoteOf(resolved: Resolution): QuoteBody {
  return {
    status: resolved.cart ? "READY" : "INCOMPLETE",
    answer: resolved.answer,
    issues: resolved.issues,
    cart: resolved.cart,
    intent: resolved.intent,
  };
}

export async function quoteShop(
  query: string,
  agentName: string,
  useAlternatives = false,
  shopSlug?: string,
): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const { assertAcceptingOrders } = await import("./pause");
  const accepting = await assertAcceptingOrders(shop);
  if (!accepting.ok) return { ok: false, summary: accepting.summary, snapshot: await loadSnapshot(shop), pause: accepting.pause };
  const buyer = buyerFields({ query, agentName });
  if (!buyer.ok) return { ok: false, summary: buyer.summary, snapshot: await loadSnapshot(shop) };
  const resolved = await resolve(buyer.query, useAlternatives, true, shop);
  const sql = await getSql();
  await logEvent(sql, shop, buyer.agentName, "asked", buyer.wrappedQuery);
  const snapshot = await loadSnapshot(shop);
  return {
    ok: Boolean(resolved.cart),
    summary: resolved.answer,
    snapshot,
    quote: quoteOf(resolved),
  };
}
