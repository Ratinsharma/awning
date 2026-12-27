#!/usr/bin/env node
/**
 * Phase 5 load / rate-limit probe. No dependencies (global fetch).
 *
 * What it proves, and what it does not:
 *  - mode=mcp (default): POSTs browse_menu (read-only tool) at the MCP
 *    endpoint. The per-IP in-memory bucket in mcp.server.ts allows a
 *    60-token burst refilling 60/min, so a >70-request burst from one
 *    IP should start returning HTTP 429. This verifies the brake
 *    exists on THIS instance; it does not prove a shared-store quota,
 *    per-shop/per-key limits, or behaviour behind a proxy (the bucket
 *    keys on x-forwarded-for — see docs/hardening-phase5.md).
 *  - mode=health: GET /healthz load check (no rate limit expected;
 *    reports latency percentiles and error rate only).
 *
 * Safety: localhost only unless --allow-remote; hard cap 300 requests.
 * This is a brake check, not a load test — do not point it at anything
 * you do not own, and never at a deployment with real orders.
 *
 * Usage:
 *   node scripts/load-rate-limit.mjs                      # 90 MCP POSTs, concurrency 10
 *   node scripts/load-rate-limit.mjs --requests 150 --concurrency 25
 *   node scripts/load-rate-limit.mjs --mode health --requests 200
 * Exit code: 0 unless --expect-429 (default in mcp mode when
 * requests > 70) sees no 429, or any 5xx / network error occurs.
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
const mode = opt("--mode", "mcp");
const requests = Math.min(300, Math.max(1, Number(opt("--requests", "90")) || 90));
const concurrency = Math.min(50, Math.max(1, Number(opt("--concurrency", "10")) || 10));
const expect429 = flag("--no-expect-429") ? false : mode === "mcp" && requests > 70;

const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(base);
if (!isLocal && !flag("--allow-remote")) {
  console.error(
    `Refusing to load-test non-local base ${base} without --allow-remote (your own demo only).`,
  );
  process.exit(2);
}
if (mode !== "mcp" && mode !== "health") {
  console.error(`Unknown --mode ${mode} (expected mcp|health)`);
  process.exit(2);
}

async function one(i) {
  const started = performance.now();
  try {
    const res =
      mode === "health"
        ? await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(15_000) })
        : await fetch(`${base}/shops/${slug}/mcp`, {
            method: "POST",
            signal: AbortSignal.timeout(15_000),
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...(process.env.AWNING_MCP_API_KEY
                ? { "x-awning-api-key": process.env.AWNING_MCP_API_KEY }
                : {}),
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: "browse_menu", arguments: {} },
            }),
          });
    await res.arrayBuffer(); // drain so sockets recycle
    return { i, status: res.status, ms: performance.now() - started };
  } catch (error) {
    return {
      i,
      status: 0,
      ms: performance.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const results = [];
let next = 0;
async function worker() {
  while (next < requests) {
    const i = next++;
    results.push(await one(i));
  }
}

const startedAll = performance.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const wallMs = performance.now() - startedAll;

results.sort((a, b) => a.i - b.i);
const byStatus = new Map();
for (const r of results) byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) =>
  latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))].toFixed(1);
const first429 = results.find((r) => r.status === 429);
const serverErrors = results.filter((r) => r.status >= 500 || r.status === 0);

console.log(`mode=${mode} base=${base} requests=${requests} concurrency=${concurrency}`);
console.log(
  `statuses: ${[...byStatus.entries()]
    .sort()
    .map(([s, n]) => `${s || "network-error"}×${n}`)
    .join("  ")}`,
);
console.log(
  `latency ms: p50=${pct(50)} p95=${pct(95)} max=${latencies[latencies.length - 1].toFixed(1)}  wall=${wallMs.toFixed(0)}ms (${(requests / (wallMs / 1000)).toFixed(1)} req/s)`,
);
if (mode === "mcp") {
  console.log(
    first429
      ? `rate limit: first 429 at request #${first429.i + 1} (bucket: 60 burst, refill 60/min, per-IP in-memory, single instance)`
      : "rate limit: no 429 seen — bucket may have been full/refilled, requests too few, or brake missing",
  );
}
if (serverErrors.length > 0) {
  console.log(
    `FAIL ${serverErrors.length} server/network errors (first: status ${serverErrors[0].status} ${serverErrors[0].error ?? ""})`,
  );
  process.exit(1);
}
if (expect429 && !first429) {
  console.log("FAIL expected at least one 429 from the MCP rate-limit bucket");
  process.exit(1);
}
console.log("OK");
