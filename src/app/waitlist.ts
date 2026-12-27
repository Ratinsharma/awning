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
