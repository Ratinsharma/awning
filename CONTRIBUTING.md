# Contributing

Thanks for looking. Awning is pre-1.0 and Phase 0 is about truth and safety, so small, verified changes beat large speculative ones.

## Setup

Requires Node 24 (`.nvmrc`). Zero keys needed for the demo:

```bash
npm ci
AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev
```

Open http://localhost:8080 and choose **Judge**. Configuration is documented in [.env.example](.env.example); demo mode and the owner token are explained in [SECURITY.md](SECURITY.md).

## Before you open a PR

Run the same checks CI runs, and make sure they pass:

```bash
npm run typecheck
npm run lint
npm test
node --experimental-strip-types --test src/lib/evals.test.ts
npm run build
```

The eval command runs the synthetic golden fixtures in `evals/`
(matching, rules compilation, injection, vision board text) against
the real code. It is not wired into `npm test`/CI yet, so run it
manually on any change to matching, rules, untrusted-text handling,
board diff, or vision parsing. See [evals/README.md](evals/README.md).

In the PR description: what changed, why, the risk (especially anything touching orders, payments, auth, or allergens), and the test evidence. Screenshots for UI changes.

## Money-path rules

These are not style preferences; breaking one is a bug even if tests pass:

- **Idempotency is client-supplied.** `place_order` requires a key; retries return the original order. Never mint a fresh key server-side per call.
- **Replay never touches live.** Demo/Replay state cannot overwrite live orders or refunds. Missing credentials park an order for attention — never fake a capture.
- **Never invent food facts.** Prices and allergens come from the owner, never from a model, a heuristic, or a keyword guess. Unknown allergen means "ask the shop".
- **The model proposes, code decides.** Rules are enforced by deterministic code; buyer-agent text stays untrusted data and cannot trigger tools.
- **No secrets in the repo.** Not in code, tests, fixtures, or `VITE_`-prefixed variables (those ship to the browser). Sandbox keys are pasted in the UI only.
- **Honest labels.** Linden is sample data, Replay ids are not PayPal payments, sandbox is not live. Docs and UI must keep saying so.

## Scope

Check the deferred list in the README before building something large — several obvious features (webhooks, ledger, RBAC, multi-tenancy) are sequenced deliberately. For anything beyond a small fix, open an issue first so the approach can be agreed before code is written.

## Eval fixtures and known gaps

- Behaviour changes at the AI boundary land with fixtures first: a
  phrasing, owner sentence, attack, or board-text case in `evals/`
  stating the expected outcome (`item` / `clarify` / `block`, compiled
  rules, parsed items).
- Fixtures are labelled synthetic. Real buyer/owner text or board
  photos only enter with consent and pseudonymisation, provenance
  recorded per case (see `evals/README.md`).
- If current code does the wrong thing, write the desired expectation
  and mark it `gapMode: "todo"` with a substantive `knownGap` reason.
  Never assert a wrong outcome green, and never delete a fixture to
  make a suite pass. Fixing the code and retiring the todo happen in
  the same PR.
- Clarification is a pass; a wrong-item guess is a fail. Allergen and
  money fixtures are never averaged away.

## Decisions and docs

- Architectural decisions get an ADR in `docs/adr/` (next number,
  context/decision/consequences/status, index updated in the same PR).
  Proposed ADRs must say what stands in place meanwhile — an ADR is
  not evidence a feature exists.
- Behaviour or limit changes update the status table in `docs/detail.md`, SECURITY's
  known limitations, the relevant runbook (`docs/runbooks/`), and
  CHANGELOG's Unreleased section in the same PR.
- Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
