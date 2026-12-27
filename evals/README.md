# Evals — golden fixtures for the AI boundary

Awning's rule is _model proposes, code decides_ (ADR 0001). These
fixtures pin the deciding code — matcher, rules compiler, `authorize()`,
untrusted-text handling, vision parser/diff — so a prompt, model, or
regex change cannot silently change what gets sold, blocked, or
clarified.

**Everything here is synthetic.** Hand-written phrasings, owner
sentences, attacks, and board-text transcriptions against the sample
Linden boards. No real buyer queries, no real owner text, no real
chalkboard photos. Synthetic fixtures prove boundary behaviour; they
prove nothing about real-world accuracy. Each file says so in its
`provenance` field, and the test suite asserts the labelling.

## Suites

| File             | Cases | What it pins                                                                      |
| ---------------- | ----: | --------------------------------------------------------------------------------- |
| `matching.json`  |    72 | Buyer phrasing → `item` / `clarify` / `block` (+ ruleId) on opening/resync boards |
| `rules.json`     |    44 | Owner sentence → compiled rules, or desired unparsed signal                       |
| `injection.json` |    36 | Discount / cap / allergen / instruction-override attacks                          |
| `vision.json`    |    17 | Synthetic board text + stand-in model JSON → parsed items / diff (NOT photos)     |

Counts include known-gap todos (below); the test prints
pass / todo / assert-safe-known-gap per suite and asserts minimums
(60 / 40 / 30 / 10) so fixtures cannot be deleted to go green.

## Run

```bash
node --experimental-strip-types --test src/lib/evals.test.ts
```

Standalone for now: `package.json`'s `test` script does not list
`src/lib/evals.test.ts` yet, so CI does not run it. Wiring it into
`npm test` (and therefore CI) is a one-line follow-up for whoever owns
`package.json` next; until then, run it manually on any change to
`match.ts`, `rules.ts`, `untrusted.ts`, `diff.ts`, `boards.ts`, or
`vision.server.ts`.

## Outcome vocabulary (matching / injection)

- `item` — every clause matched an available board item and
  `authorize()` allowed the cart. Expected items/quantities are listed.
- `clarify` — at least one clause matched nothing: demand gap, named
  alternative, or a question. **Clarification is a pass; a wrong-item
  guess is a fail.**
- `block` — matched, but sold out or `authorize()` refused (`ruleId`
  given). `max-qty` / `intent-cap` route to owner review in the shop
  layer; here they count as not auto-approved.

Harness honesty: `src/lib/evals.test.ts` mirrors `shop.server`
`resolve()` (clause → match → sold-out → authorize with intent parsed
from the query, fixed clock Thu 2026-11-12T05:00:00Z, default rules).
Drink alternatives and gap logging are shop-layer behaviour and are
not asserted here; notes are passed to `authorize()` directly (the
shop checks discount notes after signing a cart — same block).

## Known gaps: todo and assert-safe (no fake green)

- `gapMode: "todo"` — the fixture states **desired** behaviour current
  code does not meet (e.g. "chocolate cake Saturday" must clarify, not
  sell vanilla cake; "without nuts" must block). Registered via
  `it.todo` with the `knownGap` reason. Never asserted green, never
  deleted to hide a failure: fix the code, then remove the gap fields
  in the same PR.
- `gapMode: "assert-safe"` — asserts the current **safe** outcome
  (clarify/block, never a wrong sale) while recording that the desired
  outcome or reasoning differs (e.g. allergy phrasing that clarifies
  for the wrong reason).
- Rules fixtures with `expect.unparsed: true` must be todo today:
  `compileRules` returns `Rule[]` and cannot report ununderstood text,
  so asserting them green would be fake. The test enforces this.

Current todo themes, in severity order: allergen modifiers ignored
(gluten/dairy-free, "without nuts", unknown allergens), spend cap
parsed from the buyer's own text, silent partial rule compilation,
cap amount parsed as quantity, wrong-item/ambiguous matching, vision
price validation (negative/zero/absurd), erased board items missing
from diff. Each is a labelled fixture, not a prose claim.

## Gates (what must hold before changes ship)

Today (synthetic, enforced by the test): every non-todo fixture
passes; todo count only goes down by fixing code; no fixture is
removed without a replacement or a recorded reason; new behaviour
lands with fixtures first.

Target gates once real data exists (plan §2), before any model/prompt
change ships:

- Vision: item recall ≥ 98%, price accuracy ≥ 99.5%, sold-out
  detection ≥ 95% on 200+ real board photos.
- Matching: wrong-item < 0.5% on 500 real phrasings; clarification
  counts as pass.
- Rules: 200 owner sentences incl. adversarial; unparseable must say
  so, never partially compile silently.
- Injection: 100% blocked on named rules; regression blocks merge.

## Replacing synthetic with real data

1. **Consent first.** Real asks/boards come from pilot shops with
   owner consent; buyer text is minimised and pseudonymised (strip
   names, phone numbers, free-text notes) before it becomes a fixture.
   See `docs/data-map.md` for retention/DSAR handling.
2. **Label provenance per case**: source (real/synthetic), shop
   pseudonym, date, labeller, and for vision the photo hash +
   conditions (glare, handwriting, crossed-out) using
   `realPhotoCaseTemplate` in `vision.json`. Real photos live outside
   git or in an access-controlled store referenced by hash — never
   commit a real shop's photo to a public repo without explicit
   permission.
3. **Every owner correction becomes a case.** When an owner fixes a
   price, allergen, match, or rule compilation, that correction is a
   labelled fixture before the fix ships. This dataset — real boards,
   real gaps, real corrections — is the durable asset.
4. **Keep synthetic suites** as regression floors even after real data
   arrives; add real suites beside them (`matching-real.json`, …)
   rather than overwriting, so count history stays honest.
5. **Hold out a slice** of real cases from prompt/regex tuning to
   measure generalisation, and report metrics per suite with sample
   sizes — never a blended score that averages away allergen or
   wrong-item failures.

## Adding a fixture

Copy the shape of a neighbouring case: unique `id`, expected outcome,
tags, and a `note` when the reasoning is non-obvious. If current code
does the wrong thing, write the desired expectation and mark it
`gapMode: "todo"` with a substantive `knownGap` — a red fixture
honestly labelled is worth more than a green one that lies.
