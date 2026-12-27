/**
 * Phase 5 hardening: security response headers + CORS allowlist decisions.
 *
 * Pure, dependency-free, no I/O — unit-tested in hardening-phase5.test.ts.
 *
 * STATUS: this module is NOT wired into any route yet (routes/root are
 * owned by the integrator). Until the wiring in
 * docs/hardening-phase5.md lands, responses carry none of these headers;
 * verified live 2026-12-27 against a demo dev server: /healthz, /readyz,
 * /judge and /shops/linden/mcp returned no CSP/nosniff/frame/referrer
 * headers, and MCP answered `access-control-allow-origin: *`.
 *
 * Profiles:
 *  - "html": browser pages. Full set incl. CSP, frame denial, COOP/CORP.
 *  - "api": MCP / health JSON. No CSP/frame/COOP/CORP (meaningless or
 *    harmful for cross-origin agent clients); nosniff + referrer +
 *    permissions still apply. CORS is decided separately below — an API
 *    response must never inherit the HTML profile's same-origin CORP.
 */

export type HeaderProfile = "html" | "api";

export interface SecurityHeaderOptions {
  profile?: HeaderProfile;
  /**
   * True only when the response is actually served over HTTPS (or behind
   * a TLS-terminating proxy that sets x-forwarded-proto: https). HSTS on
   * plain HTTP is ignored by browsers but upgrade-insecure-requests
   * would break local http dev, so both are gated on this.
   */
  https?: boolean;
  /**
   * Emit CSP as Content-Security-Policy-Report-Only instead of enforcing.
   * Recommended for the first deploy: TanStack hydration uses inline
   * scripts/styles, so the policy below allows 'unsafe-inline' for both
   * (documented weakness — nonce/hash plumbing is future work) and any
   * stricter policy must be proven report-only first.
   */
  cspReportOnly?: boolean;
}

/**
 * CSP for the HTML shell. Honest notes:
 * - script-src/style-src keep 'unsafe-inline': SSR hydration + Tailwind
 *   inject inline. This still blocks external script/style origins,
 *   framing, form posts to other origins, and plugin/object embeds.
 * - fonts.googleapis.com / fonts.gstatic.com: __root.tsx loads IBM Plex
 *   Mono + Newsreader from Google Fonts today. Self-hosting the fonts
 *   would let these two origins drop out (preferred, not done here).
 * - img-src data:/blob:: board-photo preview uses data URLs.
 * - connect-src 'self': server functions + MCP are same-origin from the
 *   browser. PayPal approval is a top-level redirect, not a fetch.
 */
export function contentSecurityPolicy(https = false): string {
  const directives = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ];
  if (https) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

export function securityHeaders(options: SecurityHeaderOptions = {}): Record<string, string> {
  const profile = options.profile ?? "html";
  const https = options.https ?? false;
  const headers: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    // camera=(self): owner board-photo capture. Everything else off.
    "permissions-policy": "camera=(self), microphone=(), geolocation=(), usb=(), payment=()",
  };
  if (https) {
    // No `preload`: preload-list submission is effectively irreversible
    // and must be a deliberate ops decision, not a code default.
    headers["strict-transport-security"] = "max-age=31536000; includeSubDomains";
  }
  if (profile === "html") {
    headers[
      options.cspReportOnly ? "content-security-policy-report-only" : "content-security-policy"
    ] = contentSecurityPolicy(https);
    headers["x-frame-options"] = "DENY";
    headers["cross-origin-opener-policy"] = "same-origin";
    headers["cross-origin-resource-policy"] = "same-origin";
  }
  return headers;
}

/**
 * Return a copy of `response` with the security headers set (overwriting
 * any weaker values already present). Body/status/statusText preserved;
 * multiple Set-Cookie headers are preserved where the runtime exposes
 * them (Headers iteration otherwise collapses them — auth cookies must
 * not be dropped by a header-adding middleware).
 */
export function applySecurityHeaders(
  response: Response,
  options: SecurityHeaderOptions = {},
): Response {
  const headers = new Headers(response.headers);
  const setCookies =
    typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  if (setCookies.length > 0) {
    headers.delete("set-cookie");
    for (const cookie of setCookies) headers.append("set-cookie", cookie);
  }
  for (const [name, value] of Object.entries(securityHeaders(options))) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/* ---------------------------------- CORS --------------------------------- */

/**
 * Parse an env allowlist such as AWNING_CORS_ORIGINS=
 * "https://agent.example, https://shop.example". Entries are exact
 * origins (scheme + host + optional port); no subdomain wildcards —
 * `*.example` is rejected rather than silently widened.
 */
export function parseOriginAllowlist(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const origin = part.trim().replace(/\/+$/, "");
    if (!origin) continue;
    if (origin === "*") {
      origins.push("*");
      continue;
    }
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      continue; // malformed entry: ignore, never guess
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    if (url.pathname !== "/" && url.pathname !== "") continue;
    if (url.username || url.password) continue;
    origins.push(url.origin);
  }
  return [...new Set(origins)];
}

export interface CorsDecision {
  allowed: boolean;
  headers: Record<string, string>;
}

/**
 * CORS decision for the MCP/API surface.
 *
 * Today mcp.server.ts hardcodes `access-control-allow-origin: *`. That
 * is the demo default (any browser-based agent can call it), but it must
 * not survive contact with per-shop API keys: a wildcard origin plus a
 * bearer key means any website can spend a leaked key from a victim's
 * browser. Replacement behaviour:
 *  - Origin not on the allowlist (or no Origin): no CORS headers at
 *    all. Non-browser agents (curl, server-side MCP clients) are
 *    unaffected — CORS only gates browsers.
 *  - Exact allowlist match: echo that origin, `Vary: Origin`.
 *  - Explicit "*" in the allowlist (operator opt-in, demo only): "*",
 *    and never `access-control-allow-credentials`.
 * Credentials are never allowed: auth is header/key based, not cookies.
 */
export function corsDecision(
  origin: string | null | undefined,
  allowlist: readonly string[],
  options: {
    methods?: string;
    headers?: string;
    exposeHeaders?: string;
    maxAgeSeconds?: number;
  } = {},
): CorsDecision {
  const deny: CorsDecision = { allowed: false, headers: { vary: "Origin" } };
  if (!origin) return deny;
  const normalised = origin.trim().replace(/\/+$/, "");
  const wildcard = allowlist.includes("*");
  if (!wildcard && !allowlist.includes(normalised)) return deny;
  return {
    allowed: true,
    headers: {
      "access-control-allow-origin": wildcard ? "*" : normalised,
      "access-control-allow-methods": options.methods ?? "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers":
        options.headers ??
        "content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id, x-awning-api-key, authorization",
      "access-control-expose-headers": options.exposeHeaders ?? "mcp-session-id",
      "access-control-max-age": String(options.maxAgeSeconds ?? 600),
      vary: "Origin",
    },
  };
}

/* --------------------------------- audit --------------------------------- */

/** Header names a profile is expected to carry (for scripts/CI checks). */
export function expectedHeaderNames(options: SecurityHeaderOptions = {}): string[] {
  return Object.keys(securityHeaders(options)).sort();
}

/**
 * Which expected headers are missing from a live response. Used by
 * scripts/e2e-judge-tour.mjs in --expect-headers mode and by tests.
 * Accepts a Headers object or a plain record (names case-insensitive).
 */
export function missingSecurityHeaders(
  present: Headers | Record<string, string | undefined>,
  options: SecurityHeaderOptions = {},
): string[] {
  const get =
    present instanceof Headers
      ? (name: string) => present.get(name)
      : (name: string) =>
          present[name] ?? Object.entries(present).find(([key]) => key.toLowerCase() === name)?.[1];
  return expectedHeaderNames(options).filter((name) => !get(name));
}
