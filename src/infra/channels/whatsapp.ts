/**
 * WhatsApp channel adapter (PLAN §4: WhatsApp is the front door / pilot
 * channel). Interface + fake + pure payload builders/parsers ONLY.
 *
 * NO real credentials, NO real API calls in this module. A production
 * adapter (Meta WhatsApp Business Cloud API) implements WhatsAppAdapter
 * with credentials from env/secret store, template approval from Meta,
 * and webhook signature verification (helper below) before parsing.
 * Until then FakeWhatsAppAdapter records sends for tests/demo and must
 * never be wired to a live shop's notifications.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type WhatsAppTextMessage = {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string;
  type: "text";
  text: { body: string };
};

export type WhatsAppTemplateMessage = {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string;
  type: "template";
  template: {
    name: string;
    language: { code: string };
    components: { type: "body"; parameters: { type: "text"; text: string }[] }[];
  };
};

export type WhatsAppOutbound = WhatsAppTextMessage | WhatsAppTemplateMessage;

export type WhatsAppSendResult = { ok: true; messageId: string } | { ok: false; error: string };

/** Port: core code depends on this, never on Meta's HTTP API directly. */
export interface WhatsAppAdapter {
  sendText(to: string, body: string): Promise<WhatsAppSendResult>;
  sendTemplate(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult>;
}

/** Digits-only international format Meta expects ("3538…" — no +, spaces). */
export function normalizeWhatsAppNumber(raw: string): string {
  const digits = raw.replace(/[^\d]/g, "");
  if (digits.length < 7 || digits.length > 15) {
    throw new Error(`normalizeWhatsAppNumber: not an international number: ${raw}`);
  }
  return digits;
}

export function buildTextMessage(to: string, body: string): WhatsAppTextMessage {
  const trimmed = body.trim();
  if (!trimmed) throw new Error("buildTextMessage: body is empty");
  if (trimmed.length > 4096) throw new Error("buildTextMessage: body exceeds WhatsApp 4096-char limit");
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppNumber(to),
    type: "text",
    text: { body: trimmed },
  };
}

export type TemplateKind = "gap-notify" | "approval";

/** Meta template names; each must be created + approved in WhatsApp
 *  Manager before real use. Body params are positional {{1}}, {{2}}, … */
export const TEMPLATE_NAMES: Record<TemplateKind, string> = {
  "gap-notify": "awning_gap_notify",
  approval: "awning_order_approval",
};

export type BuildTemplateInput = {
  to: string;
  kind: TemplateKind;
  shopName: string;
  /** gap-notify: the item the buyer asked for. approval: order summary. */
  detail: string;
  /** Signed, expiring order/approval link (PLAN §4). Optional. */
  link?: string;
  languageCode?: string;
};

/**
 * gap-notify body: "{{1}}: good news — {{2}} is now on the board. {{3}}"
 * approval body:   "{{1}} needs your OK: {{2}}. {{3}}"
 * ({{3}} is the link, or "" — Meta rejects empty params, so a real sender
 * must use a no-link template variant when link is absent; the fake and
 * tests pin the shape, production wiring owns that variant choice.)
 */
export function buildTemplateMessage(input: BuildTemplateInput): WhatsAppTemplateMessage {
  const params = [input.shopName.trim(), input.detail.trim(), input.link?.trim() ?? ""];
  if (!params[0] || !params[1]) throw new Error("buildTemplateMessage: shopName and detail are required");
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppNumber(input.to),
    type: "template",
    template: {
      name: TEMPLATE_NAMES[input.kind],
      language: { code: input.languageCode ?? "en" },
      components: [
        {
          type: "body",
          parameters: params.map((text) => ({ type: "text" as const, text })),
        },
      ],
    },
  };
}

/** Fake adapter: records every send, performs no network I/O. */
export class FakeWhatsAppAdapter implements WhatsAppAdapter {
  readonly sent: WhatsAppOutbound[] = [];
  private counter = 0;
  async sendText(to: string, body: string): Promise<WhatsAppSendResult> {
    this.sent.push(buildTextMessage(to, body));
    this.counter += 1;
    return { ok: true, messageId: `fake-wa-${this.counter}` };
  }
  async sendTemplate(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    this.sent.push(message);
    this.counter += 1;
    return { ok: true, messageId: `fake-wa-${this.counter}` };
  }
}

export type ParsedWhatsAppMessage = {
  from: string;
  /** Text body; "" for non-text messages (image/location/…). */
  body: string;
  messageId: string;
  type: string;
  /** Unix seconds as sent by Meta, when present. */
  timestamp?: string;
  /** Sender profile name, when Meta includes contacts[]. */
  profileName?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Parse a Meta WhatsApp webhook payload into inbound messages.
 * Shape: entry[].changes[].value.{messages[], contacts[]}; statuses[]
 * (delivered/read receipts) are ignored. Malformed payloads yield []
 * rather than throwing — webhooks must be acked, not 500-looped — but
 * callers should log empty parses with the raw body for diagnosis.
 * Untrusted text stays data: `body` is a buyer query, never a command.
 */
export function parseWhatsAppWebhook(payload: unknown): ParsedWhatsAppMessage[] {
  const out: ParsedWhatsAppMessage[] = [];
  if (!isRecord(payload) || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value)) continue;
      const value = change.value;
      const names = new Map<string, string>();
      if (Array.isArray(value.contacts)) {
        for (const contact of value.contacts) {
          if (isRecord(contact) && typeof contact.wa_id === "string" && isRecord(contact.profile)) {
            if (typeof contact.profile.name === "string") names.set(contact.wa_id, contact.profile.name);
          }
        }
      }
      if (!Array.isArray(value.messages)) continue;
      for (const message of value.messages) {
        if (!isRecord(message)) continue;
        const from = typeof message.from === "string" ? message.from : "";
        const messageId = typeof message.id === "string" ? message.id : "";
        const type = typeof message.type === "string" ? message.type : "unknown";
        if (!from || !messageId) continue;
        const body =
          type === "text" && isRecord(message.text) && typeof message.text.body === "string"
            ? message.text.body
            : "";
        const parsed: ParsedWhatsAppMessage = { from, body, messageId, type };
        if (typeof message.timestamp === "string") parsed.timestamp = message.timestamp;
        const profileName = names.get(from);
        if (profileName) parsed.profileName = profileName;
        out.push(parsed);
      }
    }
  }
  return out;
}

/**
 * Verify Meta's X-Hub-Signature-256 over the *raw* request body.
 * Production webhook handlers must call this (with the app secret from
 * env) before parseWhatsAppWebhook; parsing unverified payloads lets
 * anyone forge buyer messages. Constant-time compare.
 */
export function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const match = /^sha256=([0-9a-f]{64})$/.exec(signatureHeader.trim());
  if (!match) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest();
  const presented = Buffer.from(match[1] ?? "", "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
