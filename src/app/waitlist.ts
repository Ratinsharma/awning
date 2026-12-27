import { normaliseGap, clusterGaps, newWaitlist, notifyEligible, type GapAsk, type WaitlistEntry } from "../domain/gap.ts";
import { notifyWithConsent, type Notifier } from "../infra/channels/notify.ts";
/** Demand-loop closure core (in-memory store; DB tables in migration 0005). */
export class DemandLoop {
  asks: GapAsk[] = []; waitlist: WaitlistEntry[] = [];
  ask(buyerKey: string, text: string, contact?: string, now = new Date()): { gapKey: string; waitlisted: boolean } {
    const gapKey = normaliseGap(text);
    this.asks.push({ buyerKey, text, at: now });
    let waitlisted = false;
    if (contact) { this.waitlist.push(newWaitlist(`w_${this.waitlist.length + 1}`, "linden", gapKey, contact, now)); waitlisted = true; }
    return { gapKey, waitlisted };
  }
  inbox(typicalPriceCents = 450) { return clusterGaps(this.asks, typicalPriceCents); }
  async notifyOnAdd(gapKey: string, itemName: string, link: string, notifier: Notifier, now = new Date()): Promise<number> {
    let sent = 0;
    for (const e of this.waitlist) if (e.gapKey === gapKey && notifyEligible(e, now)) {
      const r = await notifyWithConsent(notifier, {
        shopId: e.shopId, channel: "email", to: e.contact, kind: "gap-notify",
        body: `Now available: ${itemName} — order: ${link}`,
        consent: { status: "granted", grantedAt: e.consentAt.toISOString(), expiresAt: e.expiresAt.toISOString(), source: "waitlist" },
      }, now);
      if (r.status === "sent") { e.status = "notified"; sent++; }
    }
    return sent;
  }
  convert(entryId: string, orderId: string) {
    const e = this.waitlist.find((x) => x.id === entryId);
    if (e) { e.status = "converted"; return orderId; } return null;
  }
}
export function expiringOrderLink(base: string, shopSlug: string, token: string, exp: number): string {
  return `${base}/shops/${shopSlug}?t=${encodeURIComponent(token)}&exp=${exp}`;
}

/* ---------------- DB persistence (migrations 0005 + 0006) ----------------
 * Live ask flow: awning.functions askShop / MCP ask pass an explicit
 * notify contact + consent; recordWaitlistAsk persists, in ONE statement:
 *   demand_gaps   upsert (normalised_key = domain normaliseGap)
 *   gap_asks      one row per (gap, buyer_hash) — unique-buyer counting
 *   waitlist_entries  consent record, 90-day expiry, contact HASH only
 * and maintains demand_gaps.unique_buyer_count from gap_asks.
 *
 * Exact blockers: the reachable contact address is NOT stored.
 * waitlist_entries.contact_encrypted needs an envelope-encryption key
 * (KMS/DEK) that does not exist yet, and storing plaintext would break
 * the 0005 design. Until that key + WhatsApp/email credentials exist,
 * gap-fill enqueues waitlist.notify outbox rows that park as blocked
 * (outbox.ts BlockedDelivery) — consent and demand are recorded honestly,
 * no notification is claimed. Double opt-in confirmation likewise cannot
 * be sent without a channel; consent_source records single explicit
 * opt-in pending double opt-in. */
import { createHash, randomUUID } from "node:crypto";
import type { SqlLike } from "../infra/money/persist.ts";
import { normName } from "../lib/diff.ts";

export const WAITLIST_TTL_DAYS = 90;

export function contactChannel(contact: string): "email" | "whatsapp" | null {
  const value = contact.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "email";
  if (/^\+?[0-9][0-9\s-]{6,}$/.test(value)) return "whatsapp";
  return null;
}

export function hashContact(contact: string): string {
  return createHash("sha256").update(contact.trim().toLowerCase()).digest("hex");
}

export interface WaitlistAskResult {
  gapKey: string;
  waitlisted: boolean;
  /** False when this contact already waitlisted for the gap (dedupe). */
  created: boolean;
  reason?: string;
}

export async function recordWaitlistAsk(
  sql: SqlLike,
  input: {
    shopId: string;
    query: string;
    contact?: string;
    consent?: boolean;
    channel?: "mcp" | "whatsapp" | "qr-pwa" | "instagram" | "web";
    now?: Date;
  },
): Promise<WaitlistAskResult> {
  const gapKey = normaliseGap(input.query);
  if (!gapKey) return { gapKey, waitlisted: false, created: false, reason: "empty-query" };
  const contact = input.contact?.trim() ?? "";
  if (!contact || input.consent !== true) {
    return { gapKey, waitlisted: false, created: false, reason: "no-consent-or-contact" };
  }
  const channel = contactChannel(contact);
  if (!channel) return { gapKey, waitlisted: false, created: false, reason: "unrecognised-contact" };
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + WAITLIST_TTL_DAYS * 86400_000);
  const contactHash = hashContact(contact);
  // Reuse the gap row the ask flow already logged (shop-repo logGap keys
  // demand_gaps.query by normName(clause)) instead of forking a second
  // row for the same demand; backfill normalised_key on it.
  const existing = await sql.query<{ id: string; query: string }>(
    `select id, query from demand_gaps where shop_id = $1
       and (normalised_key = $2 or query = $2 or query = $3)
     order by asks desc limit 1`,
    [input.shopId, gapKey, normName(input.query)],
  );
  const gapId = existing[0]?.id ?? `gap-${gapKey.replace(/ /g, "-").slice(0, 40)}`;
  const gapQuery = existing[0]?.query ?? gapKey;
  // One atomic statement: gap upsert -> ask insert -> unique-buyer recount
  // -> waitlist upsert (re-consent refreshes expiry, clears opt-out).
  const rows = await sql.query<{ created: boolean }>(
    `with gap as (
       insert into demand_gaps (id, shop_id, query, asks, normalised_key)
       values ($1, $2, $3, 1, $4)
       on conflict (shop_id, query) do update
         set normalised_key = coalesce(demand_gaps.normalised_key, excluded.normalised_key),
             updated_at = now()
       returning id
     ),
     ask as (
       insert into gap_asks (id, shop_id, gap_id, buyer_hash, channel)
       select $5, $2, id, $6, $7 from gap
       on conflict (gap_id, buyer_hash) do nothing
       returning id
     ),
     wl as (
       insert into waitlist_entries
         (id, shop_id, gap_key, contact_channel, contact_hash, consent_status,
          consent_at, consent_source, expires_at)
       values ($8, $2, $4, $9, $6, 'granted', $10, $11, $12)
       on conflict (shop_id, gap_key, contact_hash) do update
         set consent_status = 'granted', consent_at = excluded.consent_at,
             consent_source = excluded.consent_source, expires_at = excluded.expires_at,
             opt_out_at = null
       returning (xmax = 0) as created
     )
     select created from wl`,
    [
      gapId, input.shopId, gapQuery, gapKey, randomUUID(), contactHash,
      input.channel ?? "web", randomUUID(), channel, now.toISOString(),
      "ask-flow-explicit-pending-double-opt-in", expiresAt.toISOString(),
    ],
  );
  // Derived counter refreshed after the atomic insert: a same-statement
  // UPDATE cannot see the demand_gaps row its sibling CTE just inserted.
  await sql.query(
    `update demand_gaps set unique_buyer_count =
       (select count(*) from gap_asks where gap_id = demand_gaps.id)
     where shop_id = $1 and normalised_key = $2`,
    [input.shopId, gapKey],
  );
  return { gapKey, waitlisted: true, created: Boolean(rows[0]?.created) };
}

/** One-tap opt-out by contact (hash lookup; plaintext never stored). */
export async function optOutWaitlist(
  sql: SqlLike, shopId: string, contact: string, now = new Date(),
): Promise<number> {
  const rows = await sql.query<{ id: string }>(
    `update waitlist_entries set opt_out_at = $3, consent_status = 'denied'
     where shop_id = $1 and contact_hash = $2 and opt_out_at is null returning id`,
    [shopId, hashContact(contact), now.toISOString()],
  );
  return rows.length;
}

/**
 * Eligible waiters for a filled gap: granted, not opted out, not expired,
 * not yet notified. Used by gaps.ts addFromGap to enqueue notify rows.
 */
export async function eligibleWaiters(
  sql: SqlLike, shopId: string, gapKey: string, now = new Date(),
): Promise<{ id: string; contactChannel: string }[]> {
  const rows = await sql.query<{ id: string; contact_channel: string }>(
    `select id, contact_channel from waitlist_entries
     where shop_id = $1 and gap_key = $2 and consent_status = 'granted'
       and opt_out_at is null and notified_at is null
       and (expires_at is null or expires_at > $3)`,
    [shopId, gapKey, now.toISOString()],
  );
  return rows.map((row) => ({ id: row.id, contactChannel: row.contact_channel }));
}
