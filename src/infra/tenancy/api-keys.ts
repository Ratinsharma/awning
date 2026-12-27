/**
 * Per-shop buyer-agent API keys (PLAN §3 Phase 2: hashed, scoped
 * browse/quote/order; anonymous = browse/ask/place via the public surface).
 *
 * Format: `awnk_<prefix>_<secret>` where prefix is 8 hex chars (public
 * lookup id, safe to log/display) and secret is 32 random bytes base64url.
 * Only sha256(plaintext) is stored — a DB leak yields no usable keys, and
 * verification is a constant-time compare of equal-length digests.
 * The plaintext is returned exactly once, at generation.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { API_SCOPES, type ApiScope } from "./tenancy.ts";

export type ApiKeyRecord = {
  id: string;
  shopId: string;
  name: string;
  /** Public lookup prefix, e.g. "awnk_1a2b3c4d". Not a secret. */
  prefix: string;
  /** sha256 hex of the full plaintext key. Never store the plaintext. */
  keyHash: string;
  scopes: ApiScope[];
  createdAt: string; // ISO
  expiresAt: string | null; // ISO; null = no expiry (discouraged, allowed)
  revokedAt: string | null; // ISO
  lastUsedAt: string | null; // ISO
};

export type GeneratedApiKey = {
  /** Shown to the owner once; never persisted or logged. */
  plaintext: string;
  record: ApiKeyRecord;
};

const KEY_RE = /^awnk_([0-9a-f]{8})_([A-Za-z0-9_-]{32,})$/;

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/** Extract the public lookup prefix, or null if the key is malformed. */
export function parseApiKeyPrefix(plaintext: string): string | null {
  const match = KEY_RE.exec(plaintext.trim());
  return match ? `awnk_${match[1]}` : null;
}

export function isValidScope(value: string): value is ApiScope {
  return (API_SCOPES as readonly string[]).includes(value);
}

export type GenerateApiKeyInput = {
  id: string;
  shopId: string;
  name: string;
  scopes: readonly ApiScope[];
  expiresAt?: string | null;
  now?: Date;
  /** Injectable for deterministic tests. Must return `bytes` random bytes. */
  random?: (bytes: number) => Buffer;
};

export function generateApiKey(input: GenerateApiKeyInput): GeneratedApiKey {
  const now = input.now ?? new Date();
  const random = input.random ?? ((n: number) => randomBytes(n));
  if (!input.shopId) throw new Error("generateApiKey: shopId is required");
  if (input.scopes.length === 0) throw new Error("generateApiKey: at least one scope is required");
  for (const scope of input.scopes) {
    if (!isValidScope(scope)) throw new Error(`generateApiKey: unknown scope ${String(scope)}`);
  }
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null && !(Date.parse(expiresAt) > now.getTime())) {
    throw new Error("generateApiKey: expiresAt must be in the future");
  }
  const prefix = `awnk_${random(4).toString("hex")}`;
  const secret = random(32).toString("base64url");
  const plaintext = `${prefix}_${secret}`;
  return {
    plaintext,
    record: {
      id: input.id,
      shopId: input.shopId,
      name: input.name,
      prefix,
      keyHash: hashApiKey(plaintext),
      scopes: [...new Set(input.scopes)],
      createdAt: now.toISOString(),
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
    },
  };
}

export type ApiKeyVerifyResult =
  | { ok: true; record: ApiKeyRecord }
  | { ok: false; reason: "malformed" | "unknown-key" | "bad-secret" | "revoked" | "expired" | "wrong-shop" | "missing-scope" };

/** Constant-time digest compare; malformed stored hashes still compare
 *  against a dummy so timing does not reveal which check failed. */
function digestEqual(presentedHashHex: string, storedHashHex: string): boolean {
  const presented = Buffer.from(presentedHashHex, "hex");
  const stored = /^[0-9a-f]{64}$/.test(storedHashHex) ? Buffer.from(storedHashHex, "hex") : Buffer.alloc(32);
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

export type VerifyApiKeyOptions = {
  now?: Date;
  /** If set, the key must belong to this shop (cross-tenant guard). */
  shopId?: string;
  /** If set, the key must hold this scope. */
  requiredScope?: ApiScope;
};

/**
 * Verify a presented key against its stored record (looked up by prefix).
 * Pass `record = null` when the prefix is unknown: result is unknown-key,
 * and a dummy hash compare still runs.
 */
export function verifyApiKey(
  plaintext: string,
  record: ApiKeyRecord | null,
  options: VerifyApiKeyOptions = {},
): ApiKeyVerifyResult {
  const now = options.now ?? new Date();
  const presented = plaintext.trim();
  if (parseApiKeyPrefix(presented) === null) return { ok: false, reason: "malformed" };
  const presentedHash = hashApiKey(presented);
  if (record === null) {
    digestEqual(presentedHash, "0".repeat(64));
    return { ok: false, reason: "unknown-key" };
  }
  if (!digestEqual(presentedHash, record.keyHash)) return { ok: false, reason: "bad-secret" };
  if (record.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (record.expiresAt !== null && Date.parse(record.expiresAt) <= now.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (options.shopId !== undefined && record.shopId !== options.shopId) {
    return { ok: false, reason: "wrong-shop" };
  }
  if (options.requiredScope !== undefined && !record.scopes.includes(options.requiredScope)) {
    return { ok: false, reason: "missing-scope" };
  }
  return { ok: true, record };
}

export function hasScope(record: ApiKeyRecord, scope: ApiScope): boolean {
  return record.scopes.includes(scope);
}

/** Revocation is a state, not a delete: the row stays for audit. Idempotent. */
export function revokeApiKey(record: ApiKeyRecord, now: Date = new Date()): ApiKeyRecord {
  if (record.revokedAt !== null) return record;
  return { ...record, revokedAt: now.toISOString() };
}

/** Buyer-agent actor for tenancy.decideShopAccess, from a verified record. */
export function apiKeyActor(record: ApiKeyRecord): {
  kind: "buyer-agent";
  apiKeyId: string;
  shopId: string;
  scopes: ApiScope[];
} {
  return { kind: "buyer-agent", apiKeyId: record.id, shopId: record.shopId, scopes: [...record.scopes] };
}

/**
 * Storage port. The DB adapter (migration 0005 `api_keys`) implements this;
 * InMemoryApiKeyStore is the fake for tests/demo. Lookup is by public
 * prefix only — never query by secret or hash of a presented secret alone
 * without the prefix index.
 */
export interface ApiKeyStore {
  put(record: ApiKeyRecord): Promise<void>;
  findByPrefix(prefix: string): Promise<ApiKeyRecord | null>;
  update(record: ApiKeyRecord): Promise<void>;
}

export class InMemoryApiKeyStore implements ApiKeyStore {
  private byPrefix = new Map<string, ApiKeyRecord>();
  async put(record: ApiKeyRecord): Promise<void> {
    if (this.byPrefix.has(record.prefix)) throw new Error(`duplicate api key prefix ${record.prefix}`);
    this.byPrefix.set(record.prefix, { ...record, scopes: [...record.scopes] });
  }
  async findByPrefix(prefix: string): Promise<ApiKeyRecord | null> {
    const found = this.byPrefix.get(prefix);
    return found ? { ...found, scopes: [...found.scopes] } : null;
  }
  async update(record: ApiKeyRecord): Promise<void> {
    this.byPrefix.set(record.prefix, { ...record, scopes: [...record.scopes] });
  }
  /** Verify + stamp lastUsedAt on success. */
  async verify(plaintext: string, options: VerifyApiKeyOptions = {}): Promise<ApiKeyVerifyResult> {
    const prefix = parseApiKeyPrefix(plaintext);
    const record = prefix ? await this.findByPrefix(prefix) : null;
    const result = verifyApiKey(plaintext, record, options);
    if (result.ok) {
      const touched = { ...result.record, lastUsedAt: (options.now ?? new Date()).toISOString() };
      await this.update(touched);
      return { ok: true, record: touched };
    }
    return result;
  }
}
