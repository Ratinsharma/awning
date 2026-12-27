import type { BoardItem, DiffLine } from "@/lib/diff";
import type { CartLine, Decision, Rule } from "@/lib/rules";
import type { AttentionRoute, RefundState, ShopPauseState } from "./owner-core";

export type { AttentionRoute, RefundState, ShopPauseState };

/** Demo shop used when a caller does not name one (judge/UI/MCP default). */
export const DEFAULT_SHOP_SLUG = "linden";

/** Normalize a caller-supplied shop slug; undefined/blank = demo shop. */
export function resolveShopSlug(slug?: string | null): string {
  const clean = slug?.trim().toLowerCase();
  return clean ? clean : DEFAULT_SHOP_SLUG;
}

export type ProductRow = {
  id: string;
  sku: string;
  name: string;
  detail: string;
  priceCents: number;
  currency: "EUR";
  allergens: string[];
  /** Owner allergen-edit version (catalog.ts). Optional until shop-repo selects it. */
  allergenVersion?: number;
  leadHours: number;
  stock: number;
  available: boolean;
  paypalProductId: string | null;
};

export type OrderRow = {
  id: string;
  status: string;
  totalCents: number;
  currency: string;
  lines: { sku: string; name: string; qty: number; unitCents: number }[];
  notes: string;
  cartSignature: string | null;
  paypalOrderId: string | null;
  paypalCaptureId: string | null;
  paypalRefundId: string | null;
  idempotencyKey: string | null;
  attentionReason: string | null;
  /** Completed refunds so far (orders.refunded_cents). Optional until shop-repo selects it. */
  refundedCents?: number;
  /** owner_review expiry (created_at + APPROVAL_TTL_MS). Optional until shop-repo derives it. */
  approvalExpiresAt?: string | null;
  trackingNumber: string | null;
  trackerId: string | null;
  mode: "live" | "replay";
  blockedRule: string | null;
  agentName: string;
  createdAt: string;
};

export type GapRow = { id: string; query: string; asks: number; status: string };
export type AgentStat = { agentName: string; asks: number; blocked: number; captured: number };

export type ShopSnapshot = {
  shop: {
    id: string;
    slug: string;
    name: string;
    rules: Rule[];
    live: boolean;
    /** Buyer-visible pause state (pause.ts). Optional until shop-repo/coordinator wires it in. */
    pause?: ShopPauseState;
  };
  mode: "live" | "replay";
  products: ProductRow[];
  orders: OrderRow[];
  gaps: GapRow[];
  agents: AgentStat[];
  blocked: { id: string; reason: string; notes: string; createdAt: string }[];
};

export type ResolutionOption = { action: string; label: string; metadata?: Record<string, string> };
export type ValidationIssue = {
  code: string;
  type: "BUSINESS_RULE" | "INVENTORY_ISSUE";
  message: string;
  userMessage: string;
  variantId?: string;
  resolutionOptions: ResolutionOption[];
};

export type SignedCart = {
  lines: { sku: string; name: string; qty: number; unitCents: number }[];
  totalCents: number;
  currency: "EUR";
  signature: string;
  signedAt: string;
};

export type QuoteBody = {
  status: "READY" | "INCOMPLETE";
  answer: string;
  issues: ValidationIssue[];
  cart: SignedCart | null;
  intent: {
    text: string;
    maxCents: number | null;
    nutFree: boolean;
    signature: string;
    signedAt: string;
  };
};

export type Action = {
  ok: boolean;
  summary: string;
  detail?: string;
  snapshot: ShopSnapshot;
  quote?: QuoteBody;
  orderId?: string;
  /** Key recorded for this order; reuse it to retry place_order safely. */
  idempotencyKey?: string;
  /** True when an idempotency-key retry returned the original order. */
  duplicate?: boolean;
  approveUrl?: string | null;
  lines?: DiffLine[];
  items?: BoardItem[];
  answer?: string;
  source?: "grok" | "ledger";
  /** Machine code for callers, e.g. "needs_owner_input" from addFromGap. */
  code?: string;
  /** Pause state after pauseShop/resumeShop, or current state on refusal. */
  pause?: ShopPauseState;
  /** needs_attention rows from listNeedsAttention. */
  attention?: AttentionItem[];
  /** Refund progress after propose/approve/decline of a (partial) refund. */
  refund?: RefundState;
  /** New allergen version after updateProductAllergens. */
  allergenVersion?: number;
};

/** One needs_attention order plus its deliberate exit (attention.ts). */
export type AttentionItem = {
  orderId: string;
  status: string;
  reason: string;
  totalCents: number;
  currency: string;
  mode: "live" | "replay";
  agentName: string;
  createdAt: string;
  route: AttentionRoute;
};

/** Internal resolution result shared by resolve/place. */
export type Resolution = {
  issues: ValidationIssue[];
  lines: CartLine[];
  answer: string;
  decision: Decision | null;
  cart: SignedCart | null;
  intent: QuoteBody["intent"];
};
