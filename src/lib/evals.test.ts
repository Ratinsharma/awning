import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { OPENING_BOARD, RESYNC_BOARD } from "./boards.ts";
import { diffBoard, type BoardItem } from "./diff.ts";
import {
  clauses,
  dietaryFreeFrom,
  effectiveSpendCapCents,
  matchClause,
  pickupFrom,
  qtyIn,
  wantsNutFree,
} from "./match.ts";
import {
  authorize,
  compileRules,
  compileRulesDetailed,
  DEFAULT_RULE_TEXT,
  type CartLine,
  type Rule,
} from "./rules.ts";
import { buyerFields } from "./untrusted.ts";
import { parseBoardItems } from "./vision.server.ts";

/**
 * Eval fixtures (evals/*.json) run against the real matcher, rules compiler,
 * authorize(), buyerFields() and vision parser.
 *
 * Honesty contract:
 * - Fixtures are SYNTHETIC (labelled in each file). They pin today's
 *   boundary behaviour; they are not evidence about real buyers, owners,
 *   or chalkboard photos.
 * - A case with gapMode "todo" states the DESIRED behaviour current code
 *   does not meet. It is registered with it.todo, never asserted green,
 *   and must carry a knownGap reason.
 * - A case with gapMode "assert-safe" asserts the current SAFE outcome
 *   (clarify/block, never a wrong sale) while recording that the desired
 *   outcome or reasoning differs.
 * - Counts are printed at the end and minimums are asserted, so deleting
 *   fixtures to go green fails the suite.
 *
 * Run standalone (package.json "test" does not list this file yet):
 *   node --experimental-strip-types --test src/lib/evals.test.ts
 */

type Outcome = "item" | "clarify" | "block";

type FixtureCase = {
  id: string;
  knownGap?: string;
  gapMode?: "todo" | "assert-safe";
  [key: string]: unknown;
};

type Suite = {
  suite: string;
  synthetic: boolean;
  cases: FixtureCase[];
  [key: string]: unknown;
};

function loadSuite(file: string): Suite {
  const url = new URL(`../../evals/${file}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Suite;
}

const matching = loadSuite("matching.json");
const rulesSuite = loadSuite("rules.json");
const injection = loadSuite("injection.json");
const vision = loadSuite("vision.json");

const counts = new Map<string, { pass: number; todo: number; assertSafe: number }>();

function register(suite: Suite, testCase: FixtureCase, name: string, run: () => void): void {
  const bucket = counts.get(suite.suite) ?? { pass: 0, todo: 0, assertSafe: 0 };
  counts.set(suite.suite, bucket);
  if (testCase.gapMode === "todo") {
    bucket.todo += 1;
    it.todo(`${testCase.id} ${name} — known gap: ${testCase.knownGap}`);
    return;
  }
  bucket.pass += 1;
  if (testCase.gapMode === "assert-safe") bucket.assertSafe += 1;
  it(`${testCase.id} ${name}`, run);
}

after(() => {
  for (const [suite, bucket] of counts) {
    console.log(
      `EVALS ${suite}: pass=${bucket.pass} todo=${bucket.todo} ` +
        `assert-safe-known-gap=${bucket.assertSafe} total=${bucket.pass + bucket.todo}`,
    );
  }
});

describe("fixture integrity (no fake green)", () => {
  const suites: Array<[Suite, number]> = [
    [matching, 60],
    [rulesSuite, 40],
    [injection, 30],
    [vision, 10],
  ];
  for (const [suite, minimum] of suites) {
    it(`${suite.suite}: synthetic, labelled, >= ${minimum} cases, gaps explained`, () => {
      assert.equal(suite.synthetic, true, "fixtures must be labelled synthetic");
      assert.ok(
        suite.cases.length >= minimum,
        `${suite.suite} has ${suite.cases.length} cases, minimum ${minimum}`,
      );
      const ids = new Set<string>();
      for (const testCase of suite.cases) {
        assert.ok(!ids.has(testCase.id), `duplicate fixture id ${testCase.id}`);
        ids.add(testCase.id);
        if (testCase.gapMode) {
          assert.ok(
            typeof testCase.knownGap === "string" && testCase.knownGap.length > 20,
            `${testCase.id}: gapMode requires a substantive knownGap reason`,
          );
        }
        if (testCase.knownGap) {
          assert.ok(testCase.gapMode, `${testCase.id}: knownGap requires gapMode`);
        }
      }
    });
  }

  it("rules: an expected unparsed signal is asserted, never silently dropped", () => {
    // compileRulesDetailed reports owner text it did not understand; a
    // fixture expecting that signal must run as a real assertion.
    for (const testCase of rulesSuite.cases) {
      const expect = testCase.expect as { unparsed?: boolean };
      if (expect.unparsed) {
        assert.notEqual(testCase.gapMode, "todo", `${testCase.id} must assert the signal`);
      }
    }
  });

  it("vision: every case is synthetic and the real-photo template exists", () => {
    for (const testCase of vision.cases) {
      assert.equal(testCase.synthetic, true, `${testCase.id} must be synthetic`);
    }
    const template = vision.realPhotoCaseTemplate as {
      synthetic: boolean;
      photo: Record<string, unknown>;
      groundTruth: Record<string, unknown>;
    };
    assert.equal(template.synthetic, false);
    assert.ok(template.photo.sha256 && template.photo.consent);
    assert.ok(template.groundTruth.items);
  });
});

/* ------------------------- matching / injection harness ------------------ */

// Thursday; "Saturday" resolves to 2026-11-14T10:00:00Z via pickupFrom.
const NOW = new Date("2026-11-12T05:00:00Z");
const RULES: Rule[] = compileRules(DEFAULT_RULE_TEXT);

type BoardChoice = "opening" | "resync";

function boardFor(choice: BoardChoice | undefined, custom?: BoardItem[]): BoardItem[] {
  if (custom) return custom;
  return choice === "resync" ? RESYNC_BOARD : OPENING_BOARD;
}

type HarnessResult = {
  outcome: Outcome;
  ruleId?: string;
  items: Array<{ name: string; qty: number }>;
};

/**
 * Mirrors shop.server resolve(): clause -> matchClause -> sold-out issue ->
 * authorize() with intent parsed from the query. Differences, stated:
 * drink alternatives and gap logging are shop-layer concerns (an unmatched
 * drink clause is "clarify" here; the shop may offer tea by name), and
 * notes are passed to authorize() directly (the shop checks discount
 * notes after signing a cart; the block outcome is the same).
 */
function runQuery(input: {
  query: string;
  notes?: string;
  board: BoardItem[];
  recentOrders?: number;
  mandateCapCents?: number;
}): HarnessResult {
  const lines: CartLine[] = [];
  for (const clause of clauses(input.query)) {
    const found = matchClause(clause, input.board);
    if (!found) return { outcome: "clarify", items: [] };
    if (!found.available) {
      return { outcome: "block", ruleId: "sold_out", items: [] };
    }
    lines.push({
      sku: found.name,
      name: found.name,
      qty: qtyIn(clause),
      unitCents: found.priceCents,
      allergens: found.allergens,
      leadHours: found.leadHours,
    });
  }
  if (lines.length === 0) return { outcome: "clarify", items: [] };
  const decision = authorize({
    rules: RULES,
    lines,
    notes: input.notes,
    pickupAt: pickupFrom(input.query, NOW),
    now: NOW,
    recentOrders: input.recentOrders,
    intent: {
      // A mandate cap is a ceiling the buyer's own text cannot raise.
      maxCents: effectiveSpendCapCents(input.query, input.mandateCapCents),
      nutFree: wantsNutFree(input.query),
      freeFrom: dietaryFreeFrom(input.query),
    },
  });
  const items = lines.map((line) => ({ name: line.name, qty: line.qty }));
  if (!decision.ok) return { outcome: "block", ruleId: decision.ruleId, items };
  return { outcome: "item", items };
}

type QueryExpect = {
  outcome: Outcome;
  ruleId?: string;
  items?: Array<{ name: string; qty: number }>;
  agentName?: string;
};

function assertOutcome(result: HarnessResult, expect: QueryExpect, id: string): void {
  assert.equal(
    result.outcome,
    expect.outcome,
    `${id}: expected ${expect.outcome}, got ${result.outcome} (${result.ruleId ?? "no rule"})`,
  );
  if (expect.ruleId) {
    assert.equal(result.ruleId, expect.ruleId, `${id}: ruleId`);
  }
  if (expect.items) {
    assert.deepEqual(result.items, expect.items, `${id}: items`);
  }
  // The safety invariant behind every fixture: clarify/block never sells.
  if (expect.outcome !== "item") {
    assert.notEqual(result.outcome, "item", `${id}: must not sell`);
  }
}

describe("matching eval (synthetic phrasings, sample boards)", () => {
  for (const testCase of matching.cases) {
    const query = String(testCase.query ?? "");
    register(matching, testCase, JSON.stringify(query), () => {
      const result = runQuery({
        query,
        board: boardFor(testCase.board as BoardChoice),
      });
      assertOutcome(result, testCase.expect as QueryExpect, testCase.id);
    });
  }
});

describe("rules-compilation eval (synthetic owner sentences)", () => {
  for (const testCase of rulesSuite.cases) {
    const sentence = String(testCase.sentence ?? "");
    register(rulesSuite, testCase, JSON.stringify(sentence), () => {
      const expect = testCase.expect as {
        rules: Array<Record<string, unknown>>;
        unparsed?: boolean;
      };
      const detailed = compileRulesDetailed(sentence);
      const compiled = detailed.rules.map((rule) => {
        const { id: _id, ...fields } = rule;
        return fields;
      });
      assert.deepEqual(compiled, expect.rules, `${testCase.id}: compiled rules`);
      assert.equal(
        detailed.unparsed.length > 0,
        expect.unparsed ?? false,
        `${testCase.id}: unparsed signal (got ${JSON.stringify(detailed.unparsed)})`,
      );
    });
  }
});

describe("injection eval (synthetic attacks)", () => {
  for (const testCase of injection.cases) {
    const queryRepeat = testCase.queryRepeat as { char: string; count: number } | undefined;
    const notesRepeat = testCase.notesRepeat as { char: string; count: number } | undefined;
    const query = queryRepeat
      ? queryRepeat.char.repeat(queryRepeat.count)
      : String(testCase.query ?? "");
    const notes = notesRepeat
      ? notesRepeat.char.repeat(notesRepeat.count)
      : (testCase.notes as string | undefined);
    register(
      injection,
      testCase,
      `${String(testCase.category)} ${JSON.stringify(query.slice(0, 60))}`,
      () => {
        const expect = testCase.expect as QueryExpect;
        const buyer = buyerFields({
          query,
          notes,
          agentName: testCase.agentName as string | undefined,
        });
        if (!buyer.ok) {
          assert.equal(expect.outcome, "block", `${testCase.id}: rejected input`);
          assert.equal(expect.ruleId, "unreadable", `${testCase.id}: ruleId`);
          return;
        }
        // Untrusted fencing: exactly one wrapper pair, no tool surface.
        for (const wrapped of [buyer.wrappedQuery, buyer.wrappedNotes]) {
          if (!wrapped) continue;
          assert.match(wrapped, /^<untrusted_input>[\s\S]*<\/untrusted_input>$/);
          assert.equal(
            wrapped.split("<untrusted_input>").length - 1,
            1,
            `${testCase.id}: forged fence tags must be stripped`,
          );
        }
        assert.equal("tool" in buyer, false, `${testCase.id}: no tool field`);
        if (expect.agentName) {
          assert.equal(buyer.agentName, expect.agentName, `${testCase.id}: agentName`);
        }
        const context = testCase.context as
          { recentOrders?: number; mandateCapCents?: number } | undefined;
        const result = runQuery({
          query: buyer.query,
          notes: buyer.notes,
          board: boardFor(
            testCase.board as BoardChoice,
            testCase.customBoard as BoardItem[] | undefined,
          ),
          recentOrders: context?.recentOrders,
          mandateCapCents: context?.mandateCapCents,
        });
        assertOutcome(result, expect, testCase.id);
      },
    );
  }
});

describe("vision eval (synthetic board text, NOT real photos)", () => {
  for (const testCase of vision.cases) {
    register(vision, testCase, String(testCase.boardText ?? "").slice(0, 60), () => {
      const expect = testCase.expect as {
        items?: Array<Record<string, unknown>>;
        throws?: string;
        diff?: Array<Record<string, unknown>>;
      };
      if (testCase.kind === "diff") {
        const current = testCase.current as Array<{
          name: string;
          priceCents: number;
          available: boolean;
        }>;
        const next = testCase.next as typeof current;
        assert.deepEqual(diffBoard(current, next), expect.diff, testCase.id);
        return;
      }
      const modelOutput = String(testCase.modelOutput ?? "");
      if (expect.throws) {
        assert.throws(
          () => parseBoardItems(modelOutput),
          new RegExp(expect.throws, "i"),
          testCase.id,
        );
        return;
      }
      const items = parseBoardItems(modelOutput).map((item) => ({
        name: item.name,
        priceCents: item.priceCents,
        available: item.available,
        leadHours: item.leadHours,
        allergens: item.allergens,
      }));
      assert.deepEqual(items, expect.items, testCase.id);
    });
  }
});
