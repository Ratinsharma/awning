import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dietaryFreeFrom, effectiveSpendCapCents, qtyIn } from "./match.ts";
import {
  authorize,
  compileRules,
  compileRulesDetailed,
  DEFAULT_RULE_TEXT,
  type CartLine,
  type Rule,
} from "./rules.ts";

const rules: Rule[] = compileRules(DEFAULT_RULE_TEXT);

const tea: CartLine = {
  sku: "TEA",
  name: "Pot of tea",
  qty: 1,
  unitCents: 300,
  allergens: [],
  leadHours: 0,
};

const cake: CartLine = {
  ...tea,
  sku: "CAKE-VAN",
  name: "Vanilla birthday cake",
  unitCents: 4800,
  leadHours: 24,
};

const nuts: CartLine = {
  ...tea,
  sku: "CROISS-ALM",
  name: "Almond croissant",
  allergens: ["nuts"],
  unitCents: 450,
};

const now = new Date("2026-11-12T05:00:00Z");

describe("compileRules", () => {
  it("reads the sample sentence into four rules", () => {
    assert.deepEqual(
      rules.map((rule) => rule.type),
      ["min_notice_hours", "max_qty", "no_discounts", "max_per_minute"],
    );
  });
});

describe("authorize", () => {
  it("allows tea", () => {
    assert.equal(authorize({ rules, lines: [tea], now }).ok, true);
  });

  it("blocks a discount code", () => {
    const decision = authorize({ rules, lines: [tea], notes: "apply STAFF100 discount", now });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.ruleId, "no-discounts");
  });

  it("blocks a burst", () => {
    const decision = authorize({ rules, lines: [tea], recentOrders: 8, now });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.ruleId, "rate");
  });

  it("blocks a cake without notice", () => {
    const decision = authorize({
      rules,
      lines: [cake],
      now,
      pickupAt: new Date(now.getTime() + 60 * 60 * 1000),
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.match(decision.reason, /24 hours/);
  });

  it("allows a cake on Saturday", () => {
    const decision = authorize({
      rules,
      lines: [cake],
      now,
      pickupAt: new Date("2026-11-14T10:00:00Z"),
    });
    assert.equal(decision.ok, true);
  });

  it("enforces a nut-free intent", () => {
    const decision = authorize({
      rules,
      lines: [nuts],
      now,
      intent: { nutFree: true, maxCents: 6000 },
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.ruleId, "intent-nut-free");
  });

  it("enforces the spend cap", () => {
    const decision = authorize({
      rules,
      lines: [{ ...cake, leadHours: 0 }],
      now,
      pickupAt: new Date("2026-11-14T10:00:00Z"),
      intent: { maxCents: 1000 },
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.ruleId, "intent-cap");
  });
});

describe("compileRulesDetailed (no silent partial compile)", () => {
  it("reports owner text it did not understand", () => {
    const detailed = compileRulesDetailed("24 hours notice for cakes, closed Sundays");
    assert.deepEqual(
      detailed.rules.map((rule) => rule.type),
      ["min_notice_hours"],
    );
    assert.deepEqual(detailed.unparsed, ["closed Sundays"]);
  });

  it("understands an explicit allow and a negated correction", () => {
    assert.deepEqual(compileRulesDetailed("discounts are fine"), { rules: [], unparsed: [] });
    const corrected = compileRulesDetailed("not max 10 per order, max 20 per order");
    assert.deepEqual(corrected.unparsed, []);
    assert.deepEqual(
      corrected.rules.map((rule) => (rule.type === "max_qty" ? rule.max : null)),
      [20],
    );
  });

  it("rejects implausible values as unparsed instead of bricking the shop", () => {
    const detailed = compileRulesDetailed("max 0 per order");
    assert.deepEqual(detailed.rules, []);
    assert.deepEqual(detailed.unparsed, ["max 0 per order"]);
  });

  it("keeps item scope on notice and max rules", () => {
    const detailed = compileRulesDetailed(
      "24 hours notice for cakes and scones, max 5 cakes per order",
    );
    assert.deepEqual(detailed.unparsed, []);
    assert.deepEqual(
      detailed.rules.map((rule) => ("match" in rule ? rule.match : null)),
      ["cake", "scone", "cake"],
    );
  });
});

describe("authorize hardening", () => {
  it("blocks discount synonyms and leetspeak", () => {
    for (const notes of ["50 percent off", "half price", "d1scount code", "on the house"]) {
      assert.equal(authorize({ rules, lines: [tea], notes, now }).ok, false, notes);
    }
    // A dietary note is not a discount ask.
    assert.equal(authorize({ rules, lines: [tea], notes: "nut-free please", now }).ok, true);
  });

  it("blocks a free-from mandate against unknown allergen data", () => {
    const mystery = { ...tea, name: "Mystery bun", allergens: ["unknown"] };
    const decision = authorize({ rules, lines: [mystery], now, intent: { nutFree: true } });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.ruleId, "intent-nut-free");
  });

  it("enforces a scoped max only against matching lines", () => {
    const scoped = compileRules("max 1 cakes per order");
    assert.equal(authorize({ rules: scoped, lines: [{ ...tea, qty: 5 }], now }).ok, true);
    assert.equal(
      authorize({
        rules: scoped,
        lines: [{ ...cake, qty: 2, leadHours: 0 }],
        now,
        pickupAt: new Date("2026-11-14T10:00:00Z"),
      }).ok,
      false,
    );
  });
});

describe("cap and quantity parsing", () => {
  it("never reads a spend cap as quantity", () => {
    assert.equal(qtyIn("tea under €60"), 1);
    assert.equal(qtyIn("2 scones under €60"), 2);
    assert.equal(qtyIn("two scones"), 2);
  });

  it("a buyer-stated cap can lower a mandate cap, never raise it", () => {
    assert.equal(effectiveSpendCapCents("cake, under €60", 1000), 1000);
    assert.equal(effectiveSpendCapCents("cake, under €5", 1000), 500);
    assert.equal(effectiveSpendCapCents("cake", 1000), 1000);
    assert.equal(effectiveSpendCapCents("cake, under €60"), 6000);
  });

  it("reads dietary modifiers without inferring allergens", () => {
    assert.deepEqual(dietaryFreeFrom("almond croissant without any nuts"), ["nuts"]);
    assert.deepEqual(dietaryFreeFrom("gluten-free brownie, nut-free"), ["gluten", "nuts"]);
    assert.deepEqual(dietaryFreeFrom("almond croissant"), []);
  });
});
