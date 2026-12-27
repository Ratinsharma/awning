/**
 * Notification port + consent gate (PLAN §3 Phase 3, §4: consent for gap
 * notifications — double opt-in, one-tap opt-out, 90-day expiry; on
 * publish, waitlisted buyers get ONE message).
 *
 * Every send goes through checkConsent: no granted, unexpired,
 * not-opted-out consent = no send, whatever the caller wants. Fake and
 * console notifiers record/log only; real WhatsApp/email adapters plug
 * into the same port later (no credentials in this module).
 */

export type NotifyChannel = "whatsapp" | "email" | "console";

export type ConsentStatus = "granted" | "denied" | "unknown";

export type ConsentRecord = {
  status: ConsentStatus;
  /** When double opt-in completed (ISO). Required when granted. */
  grantedAt?: string;
  /** Consent lapses after this (ISO); default grant + 90 days. */
  expiresAt?: string;
  /** One-tap opt-out timestamp (ISO); overrides granted. */
  optedOutAt?: string;
  source?: string; // e.g. "whatsapp-double-opt-in", "qr-pwa"
};

export const CONSENT_TTL_DAYS = 90;

export function consentExpiry(grantedAt: Date): string {
  return new Date(grantedAt.getTime() + CONSENT_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

export type ConsentDecision = { allowed: boolean; reason: string };

export function checkConsent(consent: ConsentRecord, now: Date = new Date()): ConsentDecision {
  if (consent.optedOutAt) return { allowed: false, reason: "opted-out" };
  if (consent.status !== "granted") return { allowed: false, reason: `consent-${consent.status}` };
  if (!consent.grantedAt || Number.isNaN(Date.parse(consent.grantedAt))) {
    return { allowed: false, reason: "consent-missing-grant-time" };
  }
  const expiresAt = consent.expiresAt ?? consentExpiry(new Date(consent.grantedAt));
  if (Date.parse(expiresAt) <= now.getTime()) return { allowed: false, reason: "consent-expired" };
  return { allowed: true, reason: "granted" };
}

export type Notification = {
  shopId: string;
  channel: NotifyChannel;
  /** Phone (whatsapp) or email; never logged in full by console notifier. */
  to: string;
  kind: "gap-notify" | "approval" | "order-update" | "owner-digest";
  body: string;
  consent: ConsentRecord;
};

export type NotifyResult =
  | { status: "sent"; channel: NotifyChannel; messageId?: string }
  | { status: "blocked"; reason: string }
  | { status: "failed"; error: string };

/** Port. Implementations must assume consent was already checked by
 *  notifyWithConsent; direct send() calls are for tests/internal use. */
export interface Notifier {
  send(notification: Notification): Promise<NotifyResult>;
}

/** The only sanctioned send path: consent first, then the adapter. */
export async function notifyWithConsent(
  notifier: Notifier,
  notification: Notification,
  now: Date = new Date(),
): Promise<NotifyResult> {
  const decision = checkConsent(notification.consent, now);
  if (!decision.allowed) return { status: "blocked", reason: decision.reason };
  return notifier.send(notification);
}

/** Records sends (and only sends — blocked attempts never reach it via
 *  notifyWithConsent; `attempts` counts direct send() calls too). */
export class FakeNotifier implements Notifier {
  readonly sent: Notification[] = [];
  attempts = 0;
  private counter = 0;
  async send(notification: Notification): Promise<NotifyResult> {
    this.attempts += 1;
    this.sent.push(notification);
    this.counter += 1;
    return { status: "sent", channel: notification.channel, messageId: `fake-notify-${this.counter}` };
  }
}

function maskDestination(to: string): string {
  if (to.includes("@")) {
    const [local, domain] = to.split("@");
    return `${(local ?? "").slice(0, 1)}***@${domain ?? ""}`;
  }
  const digits = to.replace(/[^\d]/g, "");
  return digits.length > 4 ? `***${digits.slice(-4)}` : "***";
}

/** Dev/demo notifier: logs a redacted line, sends nothing anywhere. */
export class ConsoleNotifier implements Notifier {
  private log: (line: string) => void;
  constructor(log: (line: string) => void = (line) => console.log(line)) {
    this.log = log;
  }
  async send(notification: Notification): Promise<NotifyResult> {
    this.log(
      `[awning notify] shop=${notification.shopId} channel=${notification.channel} ` +
        `kind=${notification.kind} to=${maskDestination(notification.to)} body=${JSON.stringify(notification.body)}`,
    );
    return { status: "sent", channel: "console" };
  }
}

/** Waitlist row shape (migration 0005 waitlist_entries), consent included. */
export type WaitlistEntry = {
  id: string;
  shopId: string;
  gapKey: string; // normalised demand-gap key
  channel: NotifyChannel;
  consent: ConsentRecord;
  /** Set once the single gap-available message has gone (PLAN §4). */
  notifiedAt?: string;
};

/** A waitlist entry may be notified once, while consent is live. */
export function isWaitlistNotifiable(entry: WaitlistEntry, now: Date = new Date()): ConsentDecision {
  if (entry.notifiedAt) return { allowed: false, reason: "already-notified" };
  return checkConsent(entry.consent, now);
}
