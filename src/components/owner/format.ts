import type { OrderRow, ProductRow } from "@/lib/shop.server";

/** EU 14 allergens (Regulation (EU) No 1169/2011, Annex II). */
export const EU_ALLERGENS = [
  "gluten",
  "crustaceans",
  "egg",
  "fish",
  "peanuts",
  "soy",
  "dairy",
  "nuts",
  "celery",
  "mustard",
  "sesame",
  "sulphites",
  "lupin",
  "molluscs",
] as const;

export function allergenLabel(allergen: string): string {
  return allergen.charAt(0).toUpperCase() + allergen.slice(1);
}

export function allergensText(product: ProductRow): string {
  if (product.allergens.length === 0) return "Allergens: none listed — ask the shop";
  return `Contains: ${product.allergens.map(allergenLabel).join(", ")}`;
}

/** Café words for order statuses; raw status strings never reach the owner. */
export function plainStatus(status: string): string {
  switch (status) {
    case "owner_review":
      return "Waiting for your OK";
    case "refund_proposed":
    case "refund_pending":
      return "Refund waiting for your OK";
    case "awaiting_approval":
      return "Waiting for the customer to pay";
    case "capture_pending":
      return "Payment being confirmed";
    case "captured":
      return "Paid — ready for pickup";
    case "tracked":
      return "Paid — pickup arranged";
    case "refunded":
      return "Refunded";
    case "blocked":
      return "Stopped by your rules";
    case "needs_attention":
      return "Needs a look";
    case "declined":
    case "cancelled":
    case "canceled":
      return "Declined";
    case "paused":
      return "Paused";
    default:
      return "In progress";
  }
}

/**
 * Server summaries are written for engineers; translate the banned words
 * before an owner or buyer sees them. Judge screens keep the raw text.
 */
export function plainSummary(text: string): string {
  return text
    .replace(/\bsandbox\b/gi, "test payments")
    .replace(/\bReplay capture\b/g, "Demo payment")
    .replace(/\breplay\b/gi, "demo")
    .replace(/\bcapture[ds]?\b/gi, (word) =>
      word.toLowerCase().endsWith("d") ? "paid" : "take payment",
    )
    .replace(/\bledger\b/gi, "records")
    .replace(/\bmandate\b/gi, "spending limit")
    .replace(/\bowner_review\b/g, "waiting for your OK")
    .replace(/\brefund_proposed\b|\brefund_pending\b/g, "refund waiting for your OK")
    .replace(/\bcapture_pending\b/g, "payment being confirmed")
    .replace(/\bneeds_attention\b/g, "needs a look")
    .replace(/\bawaiting_approval\b/g, "waiting for the customer to pay");
}

export function linesText(order: OrderRow): string {
  return order.lines.map((line) => `${line.qty} × ${line.name}`).join(", ") || "No items listed";
}

export function whoText(order: OrderRow): string {
  const name = order.agentName?.trim();
  if (!name || name === "buyer") return "A customer ordering online";
  if (name === "judge") return "The demo tour";
  if (name === "owner") return "You (a test order)";
  if (name === "rogue") return "A customer whose order broke your rules";
  return `A customer via ${name}`;
}

export function whenText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-IE", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function freshnessText(loadedAt: number | null, now: number): string {
  if (!loadedAt) return "Board not checked yet";
  const seconds = Math.max(0, Math.round((now - loadedAt) / 1000));
  if (seconds < 45) return "Board checked just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `Board checked ${minutes} min ago`;
  return `Board checked ${Math.round(minutes / 60)} hr ago — refresh before trusting it`;
}

/** Median board price, used only as a transparent ranking proxy for gaps. */
export function typicalPriceCents(products: ProductRow[]): number {
  const prices = products
    .map((p) => p.priceCents)
    .filter((p) => p > 0)
    .sort((a, b) => a - b);
  if (prices.length === 0) return 0;
  return prices[Math.floor(prices.length / 2)] ?? 0;
}

export function approvalCopy(order: OrderRow): {
  headline: string;
  why: string;
  consequence: string;
} {
  if (order.status === "refund_proposed" || order.status === "refund_pending") {
    return {
      headline: `Refund ${linesText(order)}?`,
      why: "A paid order was put forward for a refund, and refunds always need your OK first.",
      consequence:
        order.mode === "live"
          ? "The money goes back to the customer through PayPal. This cannot be undone."
          : "This is a demo order, so no real money moves. In live use the refund would go back through PayPal and could not be undone.",
    };
  }
  if (order.status === "needs_attention") {
    return {
      headline: `Have another look at ${linesText(order)}?`,
      why: "Something about this order could not be confirmed, so it was parked instead of guessing.",
      consequence:
        "We will try the step again and check the result before anything is marked paid.",
    };
  }
  return {
    headline: `Let this bigger order through? ${linesText(order)}`,
    why: order.blockedRule
      ? "It goes past one of your rules, so it stopped here for you instead of being refused outright."
      : "It is bigger than your usual limit, so it stopped here for you instead of being refused outright.",
    consequence:
      order.mode === "live"
        ? "The customer can then pay through PayPal and the order joins your pickup queue."
        : "This is a demo order, so no real money moves. The order then joins your pickup queue.",
  };
}
