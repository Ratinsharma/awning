/**
 * Policy v2 (src/domain/policy.ts evaluatePolicy) as the live authorize
 * path for order placement, via an adapter from the shop's compiled
 * legacy rules (src/lib/rules.ts Rule[]) + cart lines.
 *
 * Why an adapter instead of swapping rules.ts: rules.ts / match.ts /
 * resolve.ts are outside this team's ownership and the quote path still
 * uses legacy authorize(). placeShop (orders-place.ts) therefore
 * re-authorizes with policy v2 immediately before any PayPal call, and
 * records the decision (machine code + human text + rule version) on the
 * order row (policy_version / policy_reasons_json, migration 0006), in
 * order_events.reason and in the outbox payload. Legacy-only checks that
 * policy v2 does not model (per-minute rate, staff-code notes, integer
 * qty, lead-time-with-no-pickup) are evaluated here and merged into the
 * same Reason[] shape so callers see one decision.
 *
 * Not modelled yet (exact blockers, not silently dropped):
 * - openingHours / blackoutDates / pickup slot capacity: no shop config
 *   source exists in the DB (shops has timezone/currency only, 0005).
 *   evaluatePolicy supports them; wire when owner config lands.
 * - policy_versions table (0005) is not yet written by saveRules
 *   (catalog.ts, other team), so version is the constant POLICY_VERSION
 *   below rather than a DB row version. Reasons still cite it.
 */
import { evaluatePolicy, type Policy, type PolicyLine, type Reason } from "../../domain/policy.ts";
import { isAllergen, type Allergen, type Product } from "../../domain/catalog.ts";
import type { CartLine, Rule } from "../../lib/rules.ts";

export const POLICY_VERSION = 2;

export interface LivePolicyDecision {
  ok: boolean;
  /** First blocking rule id (legacy Decision shape), "ok" when allowed. */
  ruleId: string;
  /** Human summary of the first blocking reason, "" when allowed. */
  reason: string;
  /** Every blocking reason: machine code + human text + rule version. */
  reasons: Reason[];
  policyVersion: number;
  totalCents: number;
}

export interface LiveProductInfo {
  sku: string;
  stock: number;
  available: boolean;
  category?: string;
}

const STAFF_CODE = /\bstaff\s*\d+\b/i;

function shopLocalParts(now: Date, timeZone: string): { date: string; day: number; time: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const days: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    day: days[get("weekday")] ?? now.getDay(),
    time: `${get("hour")}:${get("minute")}`,
  };
}

/** Compile legacy shop rules + buyer intent into a domain Policy v2. */
export function compileLivePolicy(input: {
  rules: Rule[];
  intent?: { maxCents?: number | null } | null;
}): Policy {
  const policy: Policy = { version: POLICY_VERSION };
  for (const rule of input.rules) {
    if (rule.type === "max_qty") policy.maxQtyPerOrder = rule.max;
    if (rule.type === "no_discounts") policy.noDiscounts = true;
    // min_notice_hours is name-matched in legacy rules; it is folded into
    // each line's product leadHours in authorizeLive (policy v2 lead is
    // per-product / per-category, and lines carry no category).
    // max_per_minute has no policy v2 field; checked in authorizeLive.
  }
  if (input.intent?.maxCents != null) policy.spendCapCents = input.intent.maxCents;
  return policy;
}

export function authorizeLive(input: {
  shopId: string;
  rules: Rule[];
  lines: CartLine[];
  products?: LiveProductInfo[];
  notes?: string;
  pickupAt?: Date | null;
  now?: Date;
  /** Omit to skip the per-minute rate check (quote path already ran it). */
  recentOrders?: number;
  intent?: { maxCents?: number | null; nutFree?: boolean } | null;
  timeZone?: string;
}): LivePolicyDecision {
  const now = input.now ?? new Date();
  const reasons: Reason[] = [];
  const add = (code: string, human: string) =>
    reasons.push({ code, human, ruleVersion: POLICY_VERSION });

  if (input.lines.some((line) => line.qty < 1 || !Number.isInteger(line.qty))) {
    add("qty", "Quantity has to be a whole number.");
  }
  const rate = input.rules.find((rule) => rule.type === "max_per_minute");
  if (rate && rate.type === "max_per_minute" && input.recentOrders !== undefined && input.recentOrders >= rate.max) {
    add("rate", `Max ${rate.max} orders a minute. This burst was stopped.`);
  }
  if (input.rules.some((rule) => rule.type === "no_discounts") && STAFF_CODE.test(input.notes ?? "")) {
    add("no_discounts", "Discounts are refused. The note looked like a discount code.");
  }

  const productBySku = new Map((input.products ?? []).map((product) => [product.sku, product]));
  const policyLines: PolicyLine[] = input.lines.map((line) => {
    const notice = input.rules.find(
      (rule) =>
        rule.type === "min_notice_hours" &&
        (!rule.match || line.name.toLowerCase().includes(rule.match.toLowerCase())),
    );
    const ruleHours = notice && notice.type === "min_notice_hours" ? notice.hours : 0;
    const leadHours = Math.max(ruleHours, line.leadHours);
    if (leadHours > 0 && !input.pickupAt) {
      // Legacy semantics: a lead-time item with no pickup time cannot be
      // promised. evaluatePolicy only checks lead against a pickup time.
      add("lead_time", `${line.name} needs ${leadHours} hours' notice.`);
    }
    const info = productBySku.get(line.sku);
    const product: Product = {
      id: line.sku,
      shopId: input.shopId,
      name: line.name,
      priceCents: line.unitCents,
      currency: "EUR",
      available: info?.available ?? true,
      stock: info?.stock ?? line.qty,
      leadHours,
      category: info?.category,
      // [] = no allergens listed on the board line. Legacy authorize()
      // passes nut-free unless a nut allergen is listed; domain null
      // (unconfirmed) would newly block every nut-free order, so the
      // adapter preserves legacy semantics until owner allergen
      // confirmation state is stored per product.
      allergens: line.allergens.filter(isAllergen) as Allergen[],
    };
    return { product, qty: line.qty };
  });

  const local = shopLocalParts(now, input.timeZone ?? "Europe/Dublin");
  const decision = evaluatePolicy(compileLivePolicy(input), policyLines, {
    now,
    shopLocalDate: local.date,
    shopLocalDay: local.day,
    shopLocalTime: local.time,
    pickupAt: input.pickupAt ?? undefined,
    buyerNote: input.notes,
    mustAvoid: input.intent?.nutFree ? ["nuts", "peanuts"] : [],
  });
  for (const reason of decision.reasons) {
    // Lead-time without pickup was already added above with legacy wording.
    if (reason.code === "lead_time" && !input.pickupAt) continue;
    if (reason.code === "no_discounts" && reasons.some((r) => r.code === "no_discounts")) continue;
    // Map policy codes onto legacy rule ids where one exists, so
    // isOwnerLimit / blocked_rule values stay stable for the UI.
    const code =
      reason.code === "spend_cap" ? "intent-cap"
      : reason.code === "max_qty" ? (input.rules.find((r) => r.type === "max_qty")?.id ?? "max-qty")
      : reason.code === "allergen" && input.intent?.nutFree ? "intent-nut-free"
      : reason.code;
    reasons.push({ code, human: reason.human, ruleVersion: reason.ruleVersion });
  }

  return {
    ok: reasons.length === 0,
    ruleId: reasons[0]?.code ?? "ok",
    reason: reasons[0]?.human ?? "",
    reasons,
    policyVersion: POLICY_VERSION,
    totalCents: decision.totalCents,
  };
}

/** Compact machine+human encoding for order_events.reason / logs. */
export function encodePolicyReasons(reasons: Reason[]): string {
  return reasons.map((r) => `policy_v${r.ruleVersion}:${r.code}:${r.human}`).join("; ");
}
