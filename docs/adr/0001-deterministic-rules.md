# ADR 0001 — Deterministic rules: the model proposes, code decides

- Status: Accepted (implemented)
- Date: 2026-12-27 (decision predates this record; Phase 0)

## Context

Awning lets AI agents ask a café for food and lets a vision model read
the chalkboard. Both inputs are untrusted and probabilistic, while the
outputs move money and state allergens. A model that can decide price,
discount, quantity, or allergen safety will eventually decide wrong,
and a buyer agent that can talk the system into an exception is a
discount oracle. The owner, meanwhile, states policy in plain language
("24 hours' notice for cakes, max 10 per order, no discounts, 8 orders
a minute") and cannot audit code.

## Decision

- Plain-language policy is compiled into structured rules
  (`compileRules` in `src/lib/rules.ts`) and shown back as chips.
  Enforcement is `authorize()`: pure, deterministic, no I/O, no model.
  Same cart + same rules + same clock = same decision, with a named
  `ruleId` and a human reason.
- The model may propose: board extraction, candidate matching, rule
  drafting, gap naming. Code validates and decides; the owner confirms
  price/allergen changes and approves exceptions on a card. One tap to
  review, never one tap to commit.
- Buyer-agent text is data. It is length-checked and zod-validated
  (`buyerFields` in `src/lib/untrusted.ts`), wrapped in
  `<untrusted_input>` fencing before reaching any model or agent
  response, and never dispatched as a tool call. Tool calls are
  constructed by code from validated fields only.
- Prices and allergens are owner facts. They are never invented by a
  heuristic or inferred from keywords; unknown allergen means "ask the
  shop", and a nut-free mandate against unknown allergen data must
  block (see the known gap in `evals/injection.json` inj-024).
- Ambiguous matching clarifies; it never guesses. A wrong item is a
  failure, a clarifying question is a pass (see `evals/matching.json`).

## Consequences

- Decisions are testable without a model: `src/lib/rules.test.ts`,
  `src/lib/hardening.test.ts`, and the eval fixtures in `evals/` run
  the real `authorize()`/`compileRules()`/matcher in CI-able form.
- The compiler is deliberately small (four regexes today) and therefore
  limited. Its worst failure mode is silent partial compilation: a
  sentence it half-understands compiles to fewer rules with no signal.
  That is recorded as known-gap fixtures (rules-034, rules-041) rather
  than hidden; the fix is an explicit unparsed report read back to the
  owner before the rule version is confirmed, plus rule versioning.
- Expressiveness grows by adding rule types and compiler coverage with
  fixtures first, not by letting a model interpret policy at order time.
- Known residuals today: spend cap and nut-free intent are parsed from
  the buyer's own query text (ADR 0005, injection inj-015), dietary
  modifiers other than nut-free are ignored (match-068/069), and
  discount policy keys off notes text (inj-009…012). Each is a labelled
  todo fixture, not a silent behaviour.
