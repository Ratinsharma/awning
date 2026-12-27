import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/healthz")({
  server: { handlers: { GET: async () => {
    const { liveness } = await import("@/app/health");
    return Response.json(liveness());
  } } },
});
