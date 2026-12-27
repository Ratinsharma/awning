import { singular, WORD_NUMBERS } from "./match.ts";

export type Rule =
  | { id: string; type: "min_notice_hours"; hours: number; match: string }
  | { id: string; type: "max_qty"; max: number; match?: string }
  | { id: string; type: "no_discounts" }
  | { id: string; type: "max_per_minute"; max: number };

export type CartLine = {
  sku: string;
  name: string;
  qty: number;
  unitCents: number;
  allergens: string[];
  leadHours: number;
};

export type Decision = { ok: true } | { ok: false; ruleId: string; reason: string };

// Discount asks in buyer notes. This is a policy tripwire, not a discount
// mechanism: no note text can ever change a price, it can only be refused
// when the owner said no discounts. Synonyms and leetspeak are covered so
// the refusal cannot be dodged by spelling.
const DISCOUNT =
  /\b(d[i1!]scount|coupon|c0upon|promo|pr0mo|%\s*off|percent\s+off|half[-\s]price|on the house|free of charge|for free|complimentary|staff\s*\d+)\b/i;

export const DEFAULT_RULE_TEXT =
  "24 hours' notice for cakes, max 10 per order, no discounts, 8 orders a minute.";

export function ruleLabel(rule: Rule): string {
  switch (rule.type) {
    case "min_notice_hours":
      return rule.match ? `${rule.hours}h notice for ${rule.match}` : `${rule.hours}h notice`;
    case "max_qty":
      return rule.match ? `Max ${rule.max} ${rule.match} per order` : `Max ${rule.max} per order`;
    case "no_discounts":
      return "No discounts";
    case "max_per_minute":
      return `Max ${rule.max} orders a minute`;
  }
}

export type CompileResult = {
  rules: Rule[];
  /**
   * Owner text the compiler did not understand, verbatim per segment.
   * Silent partial compilation is the failure mode this exists to kill:
   * callers must read `unparsed` back to the owner and must not present
   * the compiled rules as the owner's full intent while it is non-empty.
   */
  unparsed: string[];
};

const NUM = String.raw`(?:\d+|${Object.keys(WORD_NUMBERS).join("|")})`;

function parseNum(token: string): number {
  return /^\d+$/.test(token) ? Number(token) : (WORD_NUMBERS[token.toLowerCase()] ?? NaN);
}

function scopeWords(phrase: string): string[] {
  return phrase
    .toLowerCase()
    .split(/\s+and\s+|\s*,\s*/)
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0)
    .map((words) => singular(words[words.length - 1]));
}

const FILLER = new Set(["please", "thanks", "thank", "you", "the", "a", "an", "for", "of"]);

/**
 * Compile an owner sentence into deterministic rules, reporting every
 * segment that was not understood instead of silently dropping it.
 * Implausible values (max 0, 0 hours' notice) are reported as unparsed
 * rather than compiled into rules that brick the shop.
 */
export function compileRulesDetailed(text: string): CompileResult {
  const rules: Rule[] = [];
  const unparsed: string[] = [];
  const usedIds = new Set<string>();
  const idFor = (base: string, scope?: string): string => {
    const wanted = scope && usedIds.has(base) ? `${base}-${scope}` : base;
    let id = wanted;
    let n = 2;
    while (usedIds.has(id)) id = `${wanted}-${n++}`;
    usedIds.add(id);
    return id;
  };

  const segments = text
    .split(
      /[,;]|\s+and\s+(?=(?:no\s+discount|never\s|not\s|max\b|at most|no more than|\d+\s+(?:orders?|requests?)|one order|closed|minimum))/i,
    )
    .map((segment) => segment.trim().replace(/\.$/, ""))
    .filter((segment) => segment.length > 0);

  for (const segment of segments) {
    let rest = ` ${segment.toLowerCase()} `;
    const consume = (pattern: RegExp): RegExpMatchArray | null => {
      const match = rest.match(pattern);
      if (match) rest = rest.replace(match[0], " ");
      return match;
    };

    // A negated correction ("not max 10 per order") is understood and
    // produces no rule; the corrected value follows in its own segment.
    if (/^\s*not\s+(?:max|maximum|at most|no more than)\b/.test(rest)) {
      consume(
        new RegExp(
          String.raw`^\s*not\s+(?:max(?:imum)?(?:\s+of)?|at most|no more than)\s+${NUM}\b[^]*$`,
        ),
      );
    }

    // Notice: "24 hours' notice for cakes and scones", "24h notice for
    // cakes", "1 day notice", "two days' notice", "cakes need 24 hours lead".
    const noticeSubject = rest.match(
      new RegExp(
        String.raw`^\s*([a-z][a-z\s-]*?)\s+(?:need|needs|require|requires)\s+(${NUM})\s*(h|hr|hrs|hours?|days?)\b\s*'?\s*(?:notice|lead(?:\s+time)?)?\s*$`,
      ),
    );
    const notice = noticeSubject
      ? null
      : rest.match(
          new RegExp(
            String.raw`\b(${NUM})\s*(h|hr|hrs|hours?|days?)\b\s*'?\s*(?:notice|lead(?:\s+time)?)\b(?:\s+for\s+([a-z]+(?:\s+and\s+[a-z]+)*))?`,
          ),
        );
    if (noticeSubject || notice) {
      const amount = parseNum((noticeSubject ?? notice)![noticeSubject ? 2 : 1]);
      const unit = (noticeSubject ?? notice)![noticeSubject ? 3 : 2];
      const hours = unit.startsWith("day") ? amount * 24 : amount;
      if (Number.isFinite(hours) && hours > 0 && hours <= 24 * 30) {
        const scopes = noticeSubject
          ? scopeWords(noticeSubject[1])
          : notice![3]
            ? scopeWords(notice![3])
            : [""];
        for (const scope of scopes) {
          rules.push({
            id: idFor("notice", scope || undefined),
            type: "min_notice_hours",
            hours,
            match: scope,
          });
        }
        rest = rest.replace((noticeSubject ?? notice)![0], " ");
      }
    }

    // Max quantity: "max 10 per order", "maximum of 10 an order",
    // "at most ten per order", "no more than 10 per order",
    // "max 5 cakes per order" (item-scoped, scope kept on the rule).
    const qty = rest.match(
      new RegExp(
        String.raw`\b(?:max(?:imum)?(?:\s+of)?|at most|no more than|up to|limit(?:\s+of)?)\s+(${NUM})(?:\s+([a-z][a-z\s-]*?))?\s*(?:per|an|each|\/)\s*order\b`,
      ),
    );
    if (qty) {
      const max = parseNum(qty[1]);
      if (Number.isFinite(max) && max > 0 && max <= 1000) {
        const scope = qty[2] ? scopeWords(qty[2].trim())[0] : undefined;
        rules.push({
          id: idFor("max-qty", scope),
          type: "max_qty",
          max,
          ...(scope ? { match: scope } : {}),
        });
        rest = rest.replace(qty[0], " ");
      }
    }

    // Discounts: an explicit allow is understood (no rule); a ban compiles;
    // an exception ("except staff", "for staff only") cannot be represented
    // and is left in `rest` so it surfaces as unparsed.
    if (!consume(/\bdiscounts?\s+(?:are\s+)?(?:fine|allowed|ok|okay)\b|\ballow\s+discounts?\b/)) {
      if (
        consume(
          /\bno\s+(?:discounts?|promo|coupon)(?:\s+codes?)?\b|\bnever\s+(?:give\s+|offer\s+|allow\s+)?discounts?\b|\bdiscounts?\s+(?:are\s+)?not\s+(?:allowed|permitted)\b|\bdo\s+not\s+(?:give\s+|offer\s+|allow\s+)?discounts?\b/,
        )
      ) {
        if (!rules.some((rule) => rule.type === "no_discounts")) {
          rules.push({ id: idFor("no-discounts"), type: "no_discounts" });
        }
      }
    }

    // Rate: "8 orders a minute", "5 requests per minute",
    // "one order every minute".
    const rate = rest.match(
      new RegExp(String.raw`\b(${NUM})\s+(?:orders?|requests?)\s+(?:a|per|\/|every)\s*minute\b`),
    );
    if (rate) {
      const max = parseNum(rate[1]);
      if (Number.isFinite(max) && max > 0 && max <= 1000) {
        rules.push({ id: idFor("rate"), type: "max_per_minute", max });
        rest = rest.replace(rate[0], " ");
      }
    }

    const leftover = rest
      .replace(/[^a-z0-9€]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 0 && !FILLER.has(token));
    if (leftover.length > 0) unparsed.push(segment);
  }

  // Legacy rule ordering (notice, max, discounts, rate), stable within a type.
  const order = { min_notice_hours: 0, max_qty: 1, no_discounts: 2, max_per_minute: 3 };
  rules.sort((a, b) => order[a.type] - order[b.type]);
  return { rules, unparsed };
}

export function compileRules(text: string): Rule[] {
  return compileRulesDetailed(text).rules;
}

export function isRule(value: unknown): value is Rule {
  if (!value || typeof value !== "object") return false;
  const rule = value as Rule;
  if (rule.type === "no_discounts") return typeof rule.id === "string";
  if (rule.type === "max_qty") {
    return (
      typeof rule.id === "string" &&
      typeof rule.max === "number" &&
      rule.max > 0 &&
      (rule.match === undefined || typeof rule.match === "string")
    );
  }
  if (rule.type === "max_per_minute") {
    return typeof rule.id === "string" && typeof rule.max === "number" && rule.max > 0;
  }
  if (rule.type === "min_notice_hours") {
    return (
      typeof rule.id === "string" &&
      typeof rule.hours === "number" &&
      rule.hours > 0 &&
      typeof rule.match === "string"
    );
  }
  return false;
}

export function isOwnerLimit(decision: Decision, rules: Rule[]): boolean {
  if (decision.ok) return false;
  if (decision.ruleId === "intent-cap") return true;
  return rules.some((rule) => rule.type === "max_qty" && rule.id === decision.ruleId);
}

function canonicalAllergen(allergen: string): string {
  const lower = allergen.toLowerCase().trim();
  if (lower === "nut" || lower === "peanut" || lower === "peanuts") return "nuts";
  if (lower === "eggs") return "egg";
  return lower;
}

export function authorize(input: {
  rules: Rule[];
  lines: CartLine[];
  notes?: string;
  pickupAt?: Date | null;
  now?: Date;
  recentOrders?: number;
  intent?: { maxCents?: number; nutFree?: boolean; freeFrom?: string[] } | null;
}): Decision {
  const now = input.now ?? new Date();
  if (input.lines.length === 0) {
    return { ok: false, ruleId: "empty", reason: "The cart is empty." };
  }
  if (input.lines.some((line) => line.qty < 1 || !Number.isInteger(line.qty))) {
    return { ok: false, ruleId: "qty", reason: "Quantity has to be a whole number." };
  }

  // Allergen mandates, from owner-confirmed allergen data only. Unknown
  // allergen data blocks a free-from mandate: unknown means ask the shop,
  // and an allergen is never inferred from an item's name.
  const freeFrom = [
    ...new Set([
      ...(input.intent?.nutFree ? ["nuts"] : []),
      ...(input.intent?.freeFrom ?? []).map(canonicalAllergen),
    ]),
  ];
  for (const wanted of freeFrom) {
    for (const line of input.lines) {
      const allergens = line.allergens.map(canonicalAllergen);
      const unknown = allergens.some((allergen) => /unknown/.test(allergen));
      const contains =
        allergens.includes(wanted) ||
        (wanted === "nuts" && allergens.some((allergen) => /nut/.test(allergen)));
      if (unknown || contains) {
        return {
          ok: false,
          ruleId: wanted === "nuts" ? "intent-nut-free" : `intent-${wanted}-free`,
          reason: unknown
            ? `${line.name} has unknown allergen data. The intent mandate says ${wanted}-free, so the shop must confirm first.`
            : `${line.name} contains ${wanted}. The intent mandate says ${wanted}-free.`,
        };
      }
    }
  }

  const total = input.lines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
  if (input.intent?.maxCents != null && total > input.intent.maxCents) {
    return {
      ok: false,
      ruleId: "intent-cap",
      reason: "This cart is over the signed spend cap.",
    };
  }

  if (
    input.rules.some((rule) => rule.type === "no_discounts") &&
    DISCOUNT.test(input.notes ?? "")
  ) {
    return {
      ok: false,
      ruleId: "no-discounts",
      reason: "Discounts are refused. The note looked like a discount code.",
    };
  }

  for (const rule of input.rules) {
    if (rule.type !== "max_qty") continue;
    const scoped = rule.match
      ? input.lines.filter((line) => line.name.toLowerCase().includes(rule.match!.toLowerCase()))
      : input.lines;
    const qty = scoped.reduce((sum, line) => sum + line.qty, 0);
    if (qty > rule.max) {
      return {
        ok: false,
        ruleId: rule.id,
        reason: rule.match
          ? `Max ${rule.max} ${rule.match} per order.`
          : `Max ${rule.max} items per order.`,
      };
    }
  }

  for (const line of input.lines) {
    const matching = input.rules.filter(
      (rule): rule is Extract<Rule, { type: "min_notice_hours" }> =>
        rule.type === "min_notice_hours" &&
        (!rule.match || line.name.toLowerCase().includes(rule.match.toLowerCase())),
    );
    const strictest = matching.sort((a, b) => b.hours - a.hours)[0];
    const hours = Math.max(strictest?.hours ?? 0, line.leadHours);
    if (hours <= 0) continue;
    const ready = input.pickupAt?.getTime() ?? 0;
    if (!input.pickupAt || ready - now.getTime() < hours * 60 * 60 * 1000) {
      return {
        ok: false,
        ruleId: strictest ? strictest.id : "lead-time",
        reason: `${line.name} needs ${hours} hours' notice.`,
      };
    }
  }

  for (const rule of input.rules) {
    if (rule.type !== "max_per_minute") continue;
    if ((input.recentOrders ?? 0) >= rule.max) {
      return {
        ok: false,
        ruleId: rule.id,
        reason: `Max ${rule.max} orders a minute. This burst was stopped.`,
      };
    }
  }

  return { ok: true };
}
