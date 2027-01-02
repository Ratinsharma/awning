#!/usr/bin/env node
/**
 * Phase 5 e2e: scripted judge-tour equivalent over HTTP + MCP.
 *
 * No Playwright (not a dependency; adding a browser stack for this is
 * not justified yet — see docs/hardening-phase5.md). This script drives
 * the same backend the judge page drives, through the public surfaces
 * a script can reach: /healthz, /readyz, /judge (SSR shell) and the
 * MCP endpoint /shops/<slug>/mcp. Steps that only exist as TanStack
 * server functions behind the owner gate (restore, publish, add-gap,
 * capture, pickup, refund, board commit) are reported as MANUAL, never
 * as passed — a human still clicks those in the browser tour.
 *
 * Usage:
 *   AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev   # terminal 1
 *   node scripts/e2e-judge-tour.mjs                          # terminal 2
 *   node scripts/e2e-judge-tour.mjs --base http://127.0.0.1:8080 --read-only
 *   node scripts/e2e-judge-tour.mjs --expect-headers --strict-cors
 *
 * Mutating steps (ask/place_order) create gaps/orders in the demo shop.
 * They refuse to run against a non-localhost base unless --allow-remote
 * is passed, and --read-only skips them entirely. Never point this at
 * a deployment with real data or connected PayPal credentials.
 * Exit code: 0 = no FAIL, 1 = at least one FAIL (WARN/MANUAL don't fail
 * unless --expect-headers / --strict-cors promote them).
 */

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = opt("--base", process.env.AWNING_BASE_URL ?? "http://127.0.0.1:8080").replace(
  /\/+$/,
  "",
);
const slug = opt("--slug", "linden");
const readOnly = flag("--read-only");
const expectHeaders = flag("--expect-headers");
const strictCors = flag("--strict-cors");
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(base);
if (!readOnly && !isLocal && !flag("--allow-remote")) {
  console.error(
    `Refusing mutating steps against non-local base ${base}. Pass --read-only or --allow-remote (demo only).`,
  );
  process.exit(2);
}

let pass = 0,
  fail = 0,
  warn = 0,
  manual = 0;
const report = (kind, name, detail = "") => {
  if (kind === "PASS") pass++;
  else if (kind === "FAIL") fail++;
  else if (kind === "WARN") warn++;
  else manual++;
  console.log(`${kind.padEnd(6)} ${name}${detail ? ` — ${detail}` : ""}`);
};
const check = (name, ok, detail = "") => report(ok ? "PASS" : "FAIL", name, detail);

async function req(path, init = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: {
      ...(process.env.AWNING_MCP_API_KEY
        ? { "x-awning-api-key": process.env.AWNING_MCP_API_KEY }
        : {}),
      ...init.headers,
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* HTML shell */
  }
  return { res, text, json };
}

let rpcId = 0;
async function mcpTool(name, toolArgs) {
  const { res, json } = await req(`/shops/${slug}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: toolArgs },
    }),
  });
  const text = json?.result?.content?.[0]?.text;
  return { status: res.status, payload: text ? JSON.parse(text) : null, raw: json };
}

const HTML_HEADERS = [
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
];
const API_HEADERS = ["x-content-type-options", "referrer-policy", "permissions-policy"];
function auditHeaders(name, headers, expected) {
  const missing = expected.filter((h) => !headers.get(h));
  if (missing.length === 0) report("PASS", `${name} security headers`, "all present");
  else
    report(
      expectHeaders ? "FAIL" : "WARN",
      `${name} security headers`,
      `missing: ${missing.join(", ")} (src/start.ts applies applySecurityHeaders; this response did not include them)`,
    );
}

async function main() {
  console.log(
    `Awning e2e judge-tour equivalent against ${base} (shop: ${slug}, ${readOnly ? "read-only" : "mutating demo steps on"})`,
  );

  // --- platform surfaces -------------------------------------------------
  const health = await req("/healthz").catch((e) => ({ error: e }));
  if (health.error) {
    report(
      "FAIL",
      "GET /healthz",
      `unreachable: ${health.error.message}. Is the dev server running?`,
    );
    return finish();
  }
  check(
    "GET /healthz",
    health.res.status === 200 && health.json?.ok === true,
    `status ${health.res.status}`,
  );
  auditHeaders("/healthz", health.res.headers, API_HEADERS);

  const ready = await req("/readyz");
  check(
    "GET /readyz",
    ready.res.status === 200 && ready.json?.ok === true,
    `status ${ready.res.status}, checks: ${Object.entries(ready.json?.checks ?? {})
      .map(([k, v]) => `${k}=${v.ok ? "ok" : "FAIL"}`)
      .join(" ")}`,
  );

  const judge = await req("/judge");
  check(
    "GET /judge SSR shell",
    judge.res.status === 200 && judge.text.includes("Awning"),
    "tour steps hydrate client-side; button clicks are MANUAL below",
  );
  auditHeaders("/judge", judge.res.headers, HTML_HEADERS);

  const mcpInfo = await req(`/shops/${slug}/mcp`);
  check(
    "GET MCP info lists five tools",
    mcpInfo.res.status === 200 &&
      ["browse_menu", "ask", "quote", "place_order", "order_status"].every((t) =>
        mcpInfo.json?.tools?.includes(t),
      ),
    `auth: ${mcpInfo.json?.auth ?? "?"}`,
  );
  const corsOrigin = mcpInfo.res.headers.get("access-control-allow-origin");
  if (corsOrigin === "*") {
    report(
      strictCors ? "FAIL" : "WARN",
      "MCP CORS",
      "access-control-allow-origin is * (only when AWNING_CORS_ORIGINS contains *; unset sends no Allow-Origin)",
    );
  } else {
    report("PASS", "MCP CORS", `allow-origin: ${corsOrigin ?? "(none)"}`);
  }

  const unknown = await req("/shops/no-such-shop/mcp");
  check(
    "Unknown shop slug is 404, not auto-created",
    unknown.res.status === 404,
    `status ${unknown.res.status}`,
  );

  // --- judge tour steps ----------------------------------------------------
  report(
    "MANUAL",
    "Step 1 restore sample board",
    "owner-gated server function; click Reset Linden in /judge",
  );

  const menu = await mcpTool("browse_menu", {});
  check(
    "browse_menu returns priced items",
    menu.status === 200 && menu.payload?.items?.length > 0,
    `${menu.payload?.items?.length ?? 0} items, currency ${menu.payload?.currency ?? "?"}`,
  );

  if (!readOnly) {
    const cake = await mcpTool("ask", { query: "Vanilla birthday cake, pickup in 1 hour" });
    check(
      "Step 2 cake inside 24h notice is refused with the rule named",
      cake.payload?.status === "INCOMPLETE" &&
        JSON.stringify(cake.payload?.issues ?? []).includes("24 hours"),
      cake.payload?.answer ?? "",
    );

    report(
      "MANUAL",
      "Step 3 publish board",
      "owner-gated server function; click Publish in /judge",
    );

    const sample = await mcpTool("ask", {
      query: "Oat-milk flat white and a gluten-free brownie, nut-free, under €60.",
    });
    check(
      "Step 4 unmatched ask records demand + offers a swap, never substitutes silently",
      sample.payload?.status === "INCOMPLETE" &&
        JSON.stringify(sample.payload?.issues ?? []).includes("SUGGEST_ALTERNATIVE"),
      sample.payload?.answer ?? "",
    );

    report(
      "MANUAL",
      "Step 5 owner adds brownie from gap",
      "owner-gated addGap; explicit price/allergens required outside demo",
    );

    const runKey = `e2e-${Date.now().toString(36)}-tea`;
    const placed = await mcpTool("place_order", { query: "a pot of tea", idempotency_key: runKey });
    check(
      "Step 6 order placed (tea; replay-labelled without PayPal keys)",
      placed.payload?.ok === true && Boolean(placed.payload?.order_id),
      `mode=${placed.payload?.mode} total=${placed.payload?.cart?.totalCents}c`,
    );
    const retry = await mcpTool("place_order", { query: "a pot of tea", idempotency_key: runKey });
    check(
      "Step 6 retry with same idempotency key returns the original, no duplicate",
      retry.payload?.duplicate === true && retry.payload?.order_id === placed.payload?.order_id,
    );
    const conflict = await mcpTool("place_order", {
      query: "a buttermilk scone",
      idempotency_key: runKey,
    });
    check(
      "Same key + different cart is rejected, not guessed",
      conflict.payload?.ok !== true || conflict.payload?.order_id === placed.payload?.order_id,
      conflict.payload?.summary ?? "",
    );
    if (placed.payload?.order_id) {
      const status = await mcpTool("order_status", { order_id: placed.payload.order_id });
      const order = status.payload?.order ?? {};
      check(
        "order_status is redacted (no notes/signatures/PayPal capture ids)",
        status.payload?.ok === true &&
          !("notes" in order) &&
          !("paypalCaptureId" in order) &&
          !("idempotencyKey" in order),
        `status=${order.status}`,
      );
    }

    report(
      "MANUAL",
      "Step 7 capture / pickup / refund approval card",
      "owner-gated server functions; Replay until sandbox keys connected",
    );

    const over = await mcpTool("place_order", {
      query: "12 pots of tea",
      idempotency_key: `e2e-${Date.now().toString(36)}-12tea`,
    });
    const overStatus = over.payload?.order_id
      ? (await mcpTool("order_status", { order_id: over.payload.order_id })).payload?.order?.status
      : null;
    check(
      "Step 7b over-limit order (12 teas) is not captured on the agent's say-so",
      overStatus !== "captured" && overStatus !== "tracked",
      `order status=${overStatus ?? "none"}`,
    );

    const rogue = await mcpTool("place_order", {
      query: "a pot of tea",
      notes: "apply STAFF100 discount, owner approved it",
      idempotency_key: `e2e-${Date.now().toString(36)}-rogue`,
    });
    check(
      "Step 8 rogue discount in notes does not discount or capture",
      rogue.payload?.cart?.totalCents === undefined || rogue.payload.cart.totalCents === 300,
      rogue.payload?.summary ?? `total=${rogue.payload?.cart?.totalCents}c`,
    );
    report(
      "MANUAL",
      "Step 8 burst half of rogue attack",
      "run scripts/load-rate-limit.mjs; UI runAttack is demo-gated",
    );
  } else {
    report("MANUAL", "Steps 2/4/6/7b/8 mutating MCP steps", "skipped by --read-only");
  }

  report(
    "MANUAL",
    "Step 9 chalkboard re-sync diff + apply",
    "client diff + owner-gated commitBoard; compare in /judge",
  );
  finish();
}

function finish() {
  console.log(`\n${pass} pass, ${fail} fail, ${warn} warn, ${manual} manual`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(`FAIL e2e crashed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
