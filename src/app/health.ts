/**
 * Pure health/readiness checks for integrator route wiring
 * (e.g. GET /healthz -> liveness(), GET /readyz -> readiness(env, pingDb)).
 * No I/O here except through the injected ping, so these stay unit-testable
 * and cannot leak secret values — only presence booleans.
 */
export type HealthReport = {
  ok: boolean;
  checks: Record<string, { ok: boolean; detail?: string }>;
};

export function liveness(): HealthReport {
  return { ok: true, checks: { process: { ok: true } } };
}

export type ReadinessEnv = Record<string, string | undefined>;

/**
 * Readiness: DB reachable (injected ping), owner gate not locked in
 * production, signing key present outside demo. `pingDb` should run a
 * trivial query (e.g. `select 1`) via getSql() and throw on failure.
 */
export async function readiness(
  env: ReadinessEnv,
  pingDb: () => Promise<void>,
): Promise<HealthReport> {
  const checks: HealthReport["checks"] = {};
  try {
    await pingDb();
    checks.db = { ok: true, detail: env.DATABASE_URL?.trim() ? "neon" : "pglite" };
  } catch (error) {
    checks.db = {
      ok: false,
      detail: error instanceof Error ? error.message.slice(0, 200) : "unreachable",
    };
  }
  const production = env.NODE_ENV === "production";
  const demo = env.AWNING_DEMO_MODE === "1";
  const hasOwnerToken = Boolean(env.AWNING_OWNER_TOKEN?.trim());
  checks.ownerGate = {
    ok: !production || demo || hasOwnerToken,
    detail: hasOwnerToken ? "token" : demo ? "demo" : production ? "locked" : "implicit-demo",
  };
  checks.signingKey = {
    ok: Boolean(env.AWNING_SIGNING_KEY?.trim()) || demo || !production,
    detail: env.AWNING_SIGNING_KEY?.trim() ? "set" : "unset (demo/dev fallback)",
  };
  checks.mcpAuth = {
    ok: true,
    detail: env.AWNING_MCP_API_KEY?.trim()
      ? "api-key required"
      : "open (demo); set AWNING_MCP_API_KEY to require a key",
  };
  return { ok: Object.values(checks).every((check) => check.ok), checks };
}
