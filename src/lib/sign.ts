import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * HMAC signing for carts, intents and receipts.
 *
 * Set AWNING_SIGNING_KEY in every real deployment. The fallback below is a
 * clearly-labelled DEV-ONLY key so the zero-config demo keeps working; it is
 * public knowledge (it is in this file), so signatures made with it prove
 * nothing to anyone. Deferred: per-shop keys, rotation with a dual-verify
 * window, and KMS storage (Phase 1) — verifyBody already gives rotation a
 * single place to land.
 */
const DEV_ONLY_FALLBACK_KEY = "awning-DEV-ONLY-signing-key-not-a-secret";

let warnedAboutDevKey = false;

function signingKey(): string {
  const fromEnv = typeof process !== "undefined" ? process.env.AWNING_SIGNING_KEY : undefined;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  if (!warnedAboutDevKey) {
    warnedAboutDevKey = true;
    console.warn(
      "[awning] AWNING_SIGNING_KEY is not set; using the DEV-ONLY fallback signing key. " +
        "Cart/intent signatures are forgeable until a real key is configured.",
    );
  }
  return DEV_ONLY_FALLBACK_KEY;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signBody(value: unknown): string {
  return createHmac("sha256", signingKey()).update(canonical(value)).digest("hex");
}

/** Constant-time verification of a signature produced by signBody. */
export function verifyBody(value: unknown, signature: string | null | undefined): boolean {
  if (!signature || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signBody(value), "hex");
  const presented = Buffer.from(signature, "hex");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}
