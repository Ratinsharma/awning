/**
 * Tenancy + RBAC — the single policy module (PLAN-10-10 §1 law 1, §3 Phase 0).
 *
 * Pure logic, no I/O: callers load the shop + memberships (DB layer) and ask
 * here. Deny-by-default: an action is allowed only if it appears in the
 * actor's row of RBAC_MATRIX for *that* shop. Membership in shop A grants
 * nothing in shop B (cross-tenant IDOR guard below).
 *
 * Actors: anonymous (browse/ask/place only), member owner|staff of a shop,
 * buyer-agent (per-shop API key, scoped browse/quote/order — see api-keys.ts).
 * Platform-admin is deliberately NOT modelled yet: no code path should be
 * able to act across tenants until it has its own audited surface.
 *
 * Deferred (not in this module): Postgres RLS as second wall, query-wrapper
 * enforcement that every query carries shop_id, Better Auth identity/MFA.
 */

export type ShopRole = "owner" | "staff";

export type Shop = {
  id: string;
  slug: string;
  name: string;
  /** IANA timezone, e.g. "Europe/Dublin". Storage is UTC; display uses this. */
  timezone: string;
  /** ISO 4217, e.g. "EUR". */
  currency: string;
  /** Demo/judge tenant: fenced, resettable, never holds live credentials. */
  demo: boolean;
  live?: boolean;
};

export type ShopMember = {
  shopId: string;
  userId: string;
  role: ShopRole;
};

/** Scopes a buyer-agent API key may hold (PLAN §3 Phase 2). */
export type ApiScope = "browse" | "quote" | "order";
export const API_SCOPES: readonly ApiScope[] = ["browse", "quote", "order"];

/**
 * Every authorisable shop action. New server functions must add a row here
 * (and to the matrix test) — an action with no matrix entry is denied to
 * everyone, including owners, until it is classified.
 */
export type ShopAction =
  | "browse" // public menu / discovery
  | "ask" // buyer query + demand-gap capture
  | "quote" // priced quote snapshot
  | "place-order"
  | "view-shop" // owner snapshot: orders, gaps, agent activity
  | "mark-pickup"
  | "mark-sold-out"
  | "edit-board"
  | "edit-prices"
  | "edit-rules"
  | "approve-order"
  | "refund"
  | "notify-waitlist"
  | "manage-members"
  | "manage-api-keys"
  | "manage-credentials" // payment credentials, signing keys
  | "restore-demo"; // wipe/reset — demo tenants only, enforced by caller

export const SHOP_ACTIONS: readonly ShopAction[] = [
  "browse",
  "ask",
  "quote",
  "place-order",
  "view-shop",
  "mark-pickup",
  "mark-sold-out",
  "edit-board",
  "edit-prices",
  "edit-rules",
  "approve-order",
  "refund",
  "notify-waitlist",
  "manage-members",
  "manage-api-keys",
  "manage-credentials",
  "restore-demo",
];

export type Actor =
  | { kind: "anonymous" }
  | { kind: "member"; userId: string; memberships: readonly ShopMember[] }
  | { kind: "buyer-agent"; apiKeyId: string; shopId: string; scopes: readonly ApiScope[] };

export const ANONYMOUS: Actor = { kind: "anonymous" };

/**
 * The RBAC matrix. Owner: everything. Staff: view + pickup + sold-out
 * (plus public browse — denying staff the public menu would be theatre).
 * Anonymous: browse/ask/place only; quoting is an agent capability.
 * Buyer-agent access is scope-derived, see SCOPE_ACTIONS.
 */
export const RBAC_MATRIX: Readonly<Record<ShopRole | "anonymous", readonly ShopAction[]>> = {
  owner: SHOP_ACTIONS,
  staff: ["browse", "view-shop", "mark-pickup", "mark-sold-out"],
  anonymous: ["browse", "ask", "place-order"],
};

/** What each API-key scope unlocks, on the key's own shop only. */
export const SCOPE_ACTIONS: Readonly<Record<ApiScope, readonly ShopAction[]>> = {
  browse: ["browse", "ask"],
  quote: ["quote"],
  order: ["place-order"],
};

/** The seeded demo tenant (migration 0005 seeds the same row). */
export const DEMO_SHOP: Shop = {
  id: "linden",
  slug: "linden",
  name: "Linden",
  timezone: "Europe/Dublin",
  currency: "EUR",
  demo: true,
  live: false,
};

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

/**
 * Resolve a shop by URL slug from an already-loaded list (DB layer supplies
 * candidates; this keeps slug rules in one tested place). Returns null for
 * unknown/invalid slugs — callers must 404, never fall back to a default
 * shop (that fallback is exactly how `const SHOP = "linden"` leaks tenants).
 */
export function resolveShopBySlug(shops: readonly Shop[], rawSlug: string): Shop | null {
  const slug = normalizeSlug(rawSlug);
  if (!isValidSlug(slug)) return null;
  return shops.find((s) => s.slug === slug) ?? null;
}

/** Explicit tenant context threaded through use-cases; every row/query is
 *  scoped by `shop.id`. `role` is the actor's role *in this shop* or null. */
export type TenantContext = {
  shop: Shop;
  actor: Actor;
  role: ShopRole | null;
  requestId?: string;
};

export function roleInShop(actor: Actor, shopId: string): ShopRole | null {
  if (actor.kind !== "member") return null;
  return actor.memberships.find((m) => m.shopId === shopId)?.role ?? null;
}

export function createTenantContext(shop: Shop, actor: Actor, requestId?: string): TenantContext {
  const ctx: TenantContext = { shop, actor, role: roleInShop(actor, shop.id) };
  if (requestId !== undefined) ctx.requestId = requestId;
  return ctx;
}

export type AccessReason =
  | "owner"
  | "staff"
  | "anonymous"
  | "api-scope"
  | "not-a-member"
  | "insufficient-role"
  | "missing-scope"
  | "wrong-shop"
  | "unknown-action";

export type AccessDecision = { allowed: boolean; reason: AccessReason };

/** Decide, never throw. Deny-by-default for unknown actions/actors. */
export function decideShopAccess(actor: Actor, shopId: string, action: ShopAction): AccessDecision {
  if (!SHOP_ACTIONS.includes(action)) return { allowed: false, reason: "unknown-action" };

  if (actor.kind === "anonymous") {
    return RBAC_MATRIX.anonymous.includes(action)
      ? { allowed: true, reason: "anonymous" }
      : { allowed: false, reason: "insufficient-role" };
  }

  if (actor.kind === "buyer-agent") {
    if (actor.shopId !== shopId) return { allowed: false, reason: "wrong-shop" };
    const allowed = actor.scopes.some((scope) => SCOPE_ACTIONS[scope]?.includes(action));
    return allowed ? { allowed: true, reason: "api-scope" } : { allowed: false, reason: "missing-scope" };
  }

  // member
  const role = roleInShop(actor, shopId);
  if (role === null) {
    // A member of some other shop acting here is the IDOR case; a member of
    // no shop is simply not a member. Both denied; reason aids audit logs.
    return { allowed: false, reason: actor.memberships.length > 0 ? "wrong-shop" : "not-a-member" };
  }
  return RBAC_MATRIX[role].includes(action)
    ? { allowed: true, reason: role }
    : { allowed: false, reason: "insufficient-role" };
}

export function canAccessShop(actor: Actor, shopId: string, action: ShopAction): boolean {
  return decideShopAccess(actor, shopId, action).allowed;
}

export class ShopAccessError extends Error {
  readonly status = 403;
  readonly reason: AccessReason;
  readonly action: ShopAction;
  readonly shopId: string;
  constructor(decision: AccessDecision, shopId: string, action: ShopAction) {
    // Message is safe to return to clients: no membership/role detail leaks
    // whether the shop exists or who belongs to it.
    super("Not allowed for this shop.");
    this.name = "ShopAccessError";
    this.reason = decision.reason;
    this.shopId = shopId;
    this.action = action;
  }
}

/** Throw ShopAccessError unless `actor` may do `action` in `shopId`. */
export function assertShopAccess(actor: Actor, shopId: string, action: ShopAction): void {
  const decision = decideShopAccess(actor, shopId, action);
  if (!decision.allowed) throw new ShopAccessError(decision, shopId, action);
}

/**
 * Cross-tenant IDOR guard for a loaded resource: the row's shop_id must be
 * the context's shop, full stop. Use after any by-id load
 * (`select ... where id = $1`) — or better, load with `and shop_id = $2`
 * and still assert, so a future query edit cannot silently drop scoping.
 */
export function assertResourceInShop<T extends { shopId: string }>(ctx: TenantContext, resource: T): T {
  if (resource.shopId !== ctx.shop.id) {
    throw new ShopAccessError({ allowed: false, reason: "wrong-shop" }, ctx.shop.id, "view-shop");
  }
  return resource;
}

/** Assert a bare shop id (e.g. from a request body) matches the context. */
export function assertSameTenant(ctx: TenantContext, shopId: string): void {
  if (shopId !== ctx.shop.id) {
    throw new ShopAccessError({ allowed: false, reason: "wrong-shop" }, ctx.shop.id, "view-shop");
  }
}

/** The one place query scoping is derived from context. */
export function tenantScope(ctx: TenantContext): { shopId: string } {
  return { shopId: ctx.shop.id };
}
