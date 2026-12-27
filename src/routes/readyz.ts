import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/readyz")({
  server: { handlers: { GET: async () => {
    const { readiness } = await import("@/app/health");
    const { getSql } = await import("@/lib/db");
    const report = await readiness(process.env, async () => {
      const sql = await getSql(); await sql`select 1 as ok`;
    });
    return Response.json(report, { status: report.ok ? 200 : 503 });
  } } },
});
