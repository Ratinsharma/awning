import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { menuForAgent, orderStatus, placeShop, quoteShop } from "./shop.server";
import { buyerFields, wrapUntrusted } from "./untrusted";
import { getSql } from "./db";
import { DbApiKeyStore, parseApiKeyPrefix } from "@/infra/tenancy/api-keys";
import type { ApiScope } from "@/infra/tenancy/tenancy";

function cors(response: Response, request?: Request): Response {
  const headers = new Headers(response.headers);
  // Exact-origin allowlist (AWNING_CORS_ORIGINS, comma-separated; "*" only
  // on explicit operator opt-in). Unset = no browser CORS grant; non-browser
  // agent clients are unaffected.
  const allowlist = (process.env.AWNING_CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request?.headers.get("origin") ?? null;
  if (allowlist.includes("*")) headers.set("access-control-allow-origin", "*");
  else if (origin && allowlist.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.append("vary", "Origin");
  }
  headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    "content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id, x-awning-api-key, authorization",
  );
  headers.set("access-control-expose-headers", "mcp-session-id");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(body: unknown, status = 200, request?: Request) {
  return cors(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }), request);
}

// Phase 0 abuse brake: per-IP token bucket for MCP POSTs (single-instance,
// in-memory; a real quota needs a shared store — see plan Phase 2).
const mcpBuckets = new Map<string, { tokens: number; updated: number }>();
function mcpRateLimited(request: Request): boolean {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const now = Date.now();
  const bucket = mcpBuckets.get(ip) ?? { tokens: 60, updated: now };
  bucket.tokens = Math.min(60, bucket.tokens + ((now - bucket.updated) / 1000) * 1); // refill 60/min
  bucket.updated = now;
  if (bucket.tokens < 1) { mcpBuckets.set(ip, bucket); return true; }
  bucket.tokens -= 1;
  mcpBuckets.set(ip, bucket);
  return false;
}

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

/**
 * MCP auth (Phase 5-A scoped keys live):
 * - Per-shop DB keys `awnk_<prefix>_<secret>` (api_keys, migration 0005;
 *   minted/revoked via awning.functions mintMcpApiKey/revokeMcpApiKey):
 *   verified against the DB for THIS shop, scopes enforced per tool
 *   (browse_menu/ask/order_status=browse, quote=quote, place_order=order).
 *   Revoked/expired/wrong-shop keys get 401; missing scope gets a tool
 *   error naming the required scope. last_used_at is stamped on success.
 * - Legacy AWNING_MCP_API_KEY env key: full scopes (constant-time compare).
 * - Neither presented and env key unset: open, judge demo only, loud warning.
 * - A presented key that matches neither is 401 even in open-demo mode:
 *   presenting a bad/revoked scoped key must never silently downgrade to
 *   anonymous full access.
 * Shops: AWNING_SHOPS comma-list allowlist, default "linden" demo only;
 * unknown slugs 404 rather than auto-creating a shop. Note shop id ==
 * slug in the current schema seeding (shops.id = slug); scoped keys are
 * bound to that id.
 */
export type McpAuth =
  | { ok: true; scopes: ApiScope[]; via: "api-key" | "env-key" | "open-demo"; apiKeyId?: string }
  | { ok: false; reason: string };

const ALL_SCOPES: ApiScope[] = ["browse", "quote", "order"];
let warnedOpenMcp = false;

export async function mcpAuth(request: Request, slug: string): Promise<McpAuth> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const presented = request.headers.get("x-awning-api-key") || bearer || "";
  if (presented && parseApiKeyPrefix(presented)) {
    try {
      const store = new DbApiKeyStore(await getSql());
      const result = await store.verify(presented, { shopId: slug });
      if (!result.ok) return { ok: false, reason: result.reason };
      return { ok: true, scopes: result.record.scopes, via: "api-key", apiKeyId: result.record.id };
    } catch (error) {
      console.error("[awning-mcp] api key lookup failed", error instanceof Error ? error.message : error);
      return { ok: false, reason: "auth-unavailable" };
    }
  }
  const expected = process.env.AWNING_MCP_API_KEY?.trim();
  if (expected) {
    const digest = (v: string) => createHash("sha256").update(v).digest();
    return presented && timingSafeEqual(digest(presented), digest(expected))
      ? { ok: true, scopes: ALL_SCOPES, via: "env-key" }
      : { ok: false, reason: presented ? "bad-key" : "key-required" };
  }
  if (presented) return { ok: false, reason: "bad-key" };
  if (!warnedOpenMcp) {
    warnedOpenMcp = true;
    console.warn("[awning-mcp] AWNING_MCP_API_KEY unset and no scoped key presented: MCP endpoint is OPEN (demo only).");
  }
  return { ok: true, scopes: ALL_SCOPES, via: "open-demo" };
}

function knownShop(slug: string): boolean {
  const allow = (process.env.AWNING_SHOPS || "linden").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return allow.includes(slug.toLowerCase());
}

function shopServer(slug: string, auth: Extract<McpAuth, { ok: true }>) {
  const scopeError = (required: ApiScope) =>
    auth.scopes.includes(required)
      ? null
      : text({ ok: false, error: "missing-scope", required_scope: required,
          summary: `This API key does not hold the '${required}' scope for this shop.` });
  const server = new McpServer({ name: "awning", version: "1.0.0" });

  server.registerTool(
    "browse_menu",
    { description: "List what this chalkboard shop can sell, with prices stored outside PayPal.", title: "Browse menu" },
    async () => scopeError("browse") ?? text(await menuForAgent(slug)),
  );

  server.registerTool(
    "ask",
    {
      title: "Ask the shop",
      description: "Ask if the shop can make something. Unmatched requests are logged as demand gaps. Cart API shaped validation_issues come back when it cannot. With notify_contact + notify_consent=true, the buyer is waitlisted (consent recorded, 90-day expiry) for when the item appears.",
      inputSchema: { query: z.string(), notify_contact: z.string().max(120).optional(), notify_consent: z.boolean().optional() },
    },
    async ({ query, notify_contact, notify_consent }) => {
      const denied = scopeError("browse");
      if (denied) return denied;
      const buyer = buyerFields({ query, agentName: "mcp" });
      if (!buyer.ok) return text({ ok: false, summary: buyer.summary, untrusted_query: wrapUntrusted(String(query).slice(0, 500)) });
      const result = await quoteShop(buyer.query, buyer.agentName, false, slug);
      let waitlist: unknown = null;
      if (notify_contact && notify_consent && result.quote?.status !== "READY") {
        const { recordWaitlistAsk } = await import("@/app/waitlist");
        waitlist = await recordWaitlistAsk(await getSql(), {
          shopId: slug, query: buyer.query, contact: notify_contact, consent: true, channel: "mcp",
        });
      }
      return text({ ...result.quote, waitlist, untrusted_query: buyer.wrappedQuery });
    },
  );

  server.registerTool(
    "quote",
    {
      title: "Quote",
      description: "Price a request. Set use_alternatives when accepting a SUGGEST_ALTERNATIVE such as tea instead of a flat white.",
      inputSchema: { query: z.string(), use_alternatives: z.boolean().optional() },
    },
    async ({ query, use_alternatives }) => {
      const denied = scopeError("quote");
      if (denied) return denied;
      const buyer = buyerFields({ query, agentName: "mcp" });
      if (!buyer.ok) return text({ ok: false, summary: buyer.summary, untrusted_query: wrapUntrusted(String(query).slice(0, 500)) });
      const result = await quoteShop(buyer.query, buyer.agentName, Boolean(use_alternatives), slug);
      return text({ ...result.quote, untrusted_query: buyer.wrappedQuery });
    },
  );

  server.registerTool(
    "place_order",
    {
      title: "Place order",
      description:
        "Create a PayPal checkout (or a labelled replay order) after the shop rules pass. Returns an approval URL in live mode. " +
        "Supply idempotency_key (a UUID you generate) and reuse the SAME key on every retry of the same order: " +
        "the original order is returned and no second PayPal order is created. Reusing a key for a different order is rejected. " +
        "If you omit it, the server generates one and returns it as idempotency_key, but a retry without that key cannot be deduped.",
      inputSchema: {
        query: z.string(),
        notes: z.string().optional(),
        use_alternatives: z.boolean().optional(),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/)
          .optional()
          .describe("Client-generated idempotency key (UUID recommended); reuse on retries of the same order."),
      },
    },
    async ({ query, notes, use_alternatives, idempotency_key }) => {
      const denied = scopeError("order");
      if (denied) return denied;
      const buyer = buyerFields({ query, notes, agentName: "mcp" });
      if (!buyer.ok) return text({ ok: false, summary: buyer.summary, untrusted_query: wrapUntrusted(String(query).slice(0, 500)) });
      const result = await placeShop({
        query: buyer.query,
        notes: buyer.notes,
        agentName: buyer.agentName,
        useAlternatives: Boolean(use_alternatives),
        idempotencyKey: idempotency_key,
        shopSlug: slug,
      });
      return text({
        ok: result.ok,
        summary: result.summary,
        order_id: result.orderId ?? null,
        idempotency_key: result.idempotencyKey ?? idempotency_key ?? null,
        duplicate: result.duplicate ?? false,
        approve_url: result.approveUrl ?? null,
        mode: result.snapshot.mode,
        validation_issues: result.quote?.issues ?? [],
        cart: result.quote?.cart ?? null,
        intent_mandate: result.quote?.intent ?? null,
        untrusted_query: buyer.wrappedQuery,
        untrusted_notes: buyer.wrappedNotes,
      });
    },
  );

  server.registerTool(
    "order_status",
    {
      title: "Order status",
      description: "Read an Awning order by its id or PayPal order id.",
      inputSchema: { order_id: z.string() },
    },
    async ({ order_id }) => {
      const denied = scopeError("browse");
      if (denied) return denied;
      const result = await orderStatus(order_id, slug);
      if (!result.ok) return text(result);
      // Redact owner/buyer-sensitive fields: no notes, signatures,
      // PayPal capture/refund ids, or idempotency keys over MCP.
      const { id, status, totalCents, currency, lines, mode, blockedRule, createdAt } = result.order;
      return text({ ok: true, order: { id, status, totalCents, currency, lines, mode, blockedRule, createdAt } });
    },
  );

  return server;
}

export async function handleShopMcp(slug: string, request: Request): Promise<Response> {
  if (!knownShop(slug)) return json({ error: "Unknown shop." }, 404, request);
  const auth = await mcpAuth(request, slug);
  if (!auth.ok) return json({ error: "MCP API key required.", reason: auth.reason }, 401, request);
  if (request.method === "POST" && mcpRateLimited(request)) return json({ error: "Rate limited. Retry shortly." }, 429, request);
  if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }), request);
  if (request.method === "GET" && !request.headers.get("accept")?.includes("text/event-stream")) {
    return json({
      name: "awning",
      shop: slug,
      transport: "mcp-streamable-http",
      tools: ["browse_menu", "ask", "quote", "place_order", "order_status"],
      auth: auth.via, scopes: auth.scopes,
    });
  }
  try {
    const server = shopServer(slug, auth);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return cors(await transport.handleRequest(request), request);
  } catch (error) {
    console.error("[awning-mcp]", error instanceof Error ? error.message : error);
    return json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }, 500, request);
  }
}
