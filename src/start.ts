import { createMiddleware, createStart } from "@tanstack/react-start";
import { applySecurityHeaders } from "@/lib/security-headers";

const securityHeadersMiddleware = createMiddleware({ type: "request" }).server(
  async ({ request, pathname, next }) => {
    const result = await next();
    const isApi =
      pathname === "/healthz" || pathname === "/readyz" || pathname.endsWith("/mcp");
    const https =
      new URL(request.url).protocol === "https:" ||
      request.headers.get("x-forwarded-proto") === "https";
    return {
      ...result,
      response: applySecurityHeaders(result.response, {
        profile: isApi ? "api" : "html",
        https,
        cspReportOnly: process.env.AWNING_CSP_REPORT_ONLY === "1",
      }),
    };
  },
);

export const startInstance = createStart(() => ({
  requestMiddleware: [securityHeadersMiddleware],
}));
