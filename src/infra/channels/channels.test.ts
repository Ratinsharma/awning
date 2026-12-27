import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  FakeWhatsAppAdapter,
  buildTemplateMessage,
  buildTextMessage,
  normalizeWhatsAppNumber,
  parseWhatsAppWebhook,
  verifyWhatsAppSignature,
} from "./whatsapp.ts";
import {
  ConsoleNotifier,
  FakeNotifier,
  checkConsent,
  consentExpiry,
  isWaitlistNotifiable,
  notifyWithConsent,
  type ConsentRecord,
  type Notification,
} from "./notify.ts";

describe("whatsapp webhook parsing", () => {
  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "123",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              contacts: [{ wa_id: "353871234567", profile: { name: "Aoife" } }],
              messages: [
                {
                  from: "353871234567",
                  id: "wamid.1",
                  timestamp: "1766830000",
                  type: "text",
                  text: { body: "Do you have a gluten-free brownie?" },
                },
                { from: "353871234567", id: "wamid.2", type: "image", image: { id: "img1" } },
              ],
              statuses: [{ id: "wamid.0", status: "delivered" }],
            },
          },
        ],
      },
    ],
  };

  it("extracts text messages with from/body/messageId, ignores statuses", () => {
    const parsed = parseWhatsAppWebhook(payload);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      from: "353871234567",
      body: "Do you have a gluten-free brownie?",
      messageId: "wamid.1",
      type: "text",
      timestamp: "1766830000",
      profileName: "Aoife",
    });
    assert.equal(parsed[1]?.body, ""); // non-text: no invented body
    assert.equal(parsed[1]?.type, "image");
  });

  it("malformed payloads yield [], never throw", () => {
    for (const bad of [null, undefined, "x", 42, {}, { entry: "no" }, { entry: [{}] }, { entry: [{ changes: [{ value: {} }] }] }]) {
      assert.deepEqual(parseWhatsAppWebhook(bad), []);
    }
  });

  it("signature verification over raw body, constant-time path", () => {
    const raw = JSON.stringify(payload);
    const secret = "meta-app-secret";
    const sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    assert.equal(verifyWhatsAppSignature(raw, sig, secret), true);
    assert.equal(verifyWhatsAppSignature(`${raw} `, sig, secret), false);
    assert.equal(verifyWhatsAppSignature(raw, sig, "wrong"), false);
    assert.equal(verifyWhatsAppSignature(raw, null, secret), false);
    assert.equal(verifyWhatsAppSignature(raw, "sha256=zz", secret), false);
  });
});

describe("whatsapp outbound builders + fake adapter (no real API)", () => {
  it("normalises numbers and builds text/template payloads", () => {
    assert.equal(normalizeWhatsAppNumber("+353 87 123 4567"), "353871234567");
    assert.throws(() => normalizeWhatsAppNumber("123"));
    assert.deepEqual(buildTextMessage("+353871234567", " hi "), {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "353871234567",
      type: "text",
      text: { body: "hi" },
    });
    const gap = buildTemplateMessage({
      to: "+353871234567", kind: "gap-notify", shopName: "Linden",
      detail: "gluten-free brownie", link: "https://awning.example/o/abc",
    });
    assert.equal(gap.template.name, "awning_gap_notify");
    assert.deepEqual(
      gap.template.components[0]?.parameters.map((p) => p.text),
      ["Linden", "gluten-free brownie", "https://awning.example/o/abc"],
    );
    const approval = buildTemplateMessage({ to: "353871234567", kind: "approval", shopName: "Linden", detail: "2 flat whites, EUR 7.60" });
    assert.equal(approval.template.name, "awning_order_approval");
  });

  it("fake adapter records sends, returns fake ids", async () => {
    const fake = new FakeWhatsAppAdapter();
    const r1 = await fake.sendText("+353871234567", "hello");
    const r2 = await fake.sendTemplate(
      buildTemplateMessage({ to: "353871234567", kind: "gap-notify", shopName: "Linden", detail: "brownie" }),
    );
    assert.deepEqual(r1, { ok: true, messageId: "fake-wa-1" });
    assert.deepEqual(r2, { ok: true, messageId: "fake-wa-2" });
    assert.equal(fake.sent.length, 2);
  });
});

describe("notify consent gate", () => {
  const now = new Date("2026-12-27T12:00:00Z");
  const granted: ConsentRecord = {
    status: "granted",
    grantedAt: "2026-12-20T12:00:00Z",
    source: "whatsapp-double-opt-in",
  };
  const notification = (consent: ConsentRecord): Notification => ({
    shopId: "linden",
    channel: "whatsapp",
    to: "+353871234567",
    kind: "gap-notify",
    body: "Linden: gluten-free brownie is on the board.",
    consent,
  });

  it("granted + live consent sends; fake records it", async () => {
    const fake = new FakeNotifier();
    const result = await notifyWithConsent(fake, notification(granted), now);
    assert.equal(result.status, "sent");
    assert.equal(fake.sent.length, 1);
    assert.equal(checkConsent(granted, now).allowed, true);
    assert.equal(consentExpiry(new Date("2026-12-20T12:00:00Z")), "2027-03-20T12:00:00.000Z");
  });

  it("unknown/denied/opted-out/expired consent blocks before the adapter", async () => {
    const cases: [ConsentRecord, string][] = [
      [{ status: "unknown" }, "consent-unknown"],
      [{ status: "denied" }, "consent-denied"],
      [{ ...granted, optedOutAt: "2026-12-26T00:00:00Z" }, "opted-out"],
      [{ status: "granted", grantedAt: "2026-08-01T00:00:00Z" }, "consent-expired"], // >90 days
      [{ status: "granted" }, "consent-missing-grant-time"],
    ];
    for (const [consent, reason] of cases) {
      const fake = new FakeNotifier();
      const result = await notifyWithConsent(fake, notification(consent), now);
      assert.deepEqual(result, { status: "blocked", reason }, reason);
      assert.equal(fake.sent.length, 0, reason);
      assert.equal(fake.attempts, 0, reason);
    }
  });

  it("waitlist: notify once only, consent still required", () => {
    const entry = { id: "w1", shopId: "linden", gapKey: "gluten-free-brownie", channel: "whatsapp" as const, consent: granted };
    assert.equal(isWaitlistNotifiable(entry, now).allowed, true);
    assert.deepEqual(isWaitlistNotifiable({ ...entry, notifiedAt: now.toISOString() }, now), {
      allowed: false, reason: "already-notified",
    });
    assert.equal(isWaitlistNotifiable({ ...entry, consent: { status: "unknown" } }, now).allowed, false);
  });

  it("console notifier redacts destination", async () => {
    const lines: string[] = [];
    const notifier = new ConsoleNotifier((line) => lines.push(line));
    const result = await notifyWithConsent(notifier, notification(granted), now);
    assert.equal(result.status, "sent");
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /\*\*\*4567/);
    assert.equal((lines[0] ?? "").includes("353871234567"), false);
  });
});
