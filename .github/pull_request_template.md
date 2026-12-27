## What and why

<!-- What changed, why now, and what deliberately did not change. -->

## Risk

<!-- Especially: orders, payments, auth, allergens, tenancy, demo mode.
     What could go wrong, who is affected, how would we notice?
     Write "none" only if you can defend it. -->

- Money path touched? (place/capture/refund/idempotency/replay)
- Auth/tenancy touched? (owner gate, snapshot redaction, MCP surface)
- Allergen/price truth touched? (board, vision, matching, rules)
- Demo vs sandbox vs live behaviour changed?

## Test evidence

<!-- Commands run and results. Paste counts, not just "tests pass". -->

```bash
npm run typecheck
npm run lint
npm test
node --experimental-strip-types --test src/lib/evals.test.ts
npm run build
```

- New/changed fixtures in `evals/`? Known-gap todos added or retired?
- Screenshot/recording for UI changes (390px owner view where relevant):

## Docs and decisions

- [ ] README / SECURITY / runbooks updated if behaviour or limits changed
- [ ] ADR added or superseded if this is an architectural decision (`docs/adr/`)
- [ ] CHANGELOG updated under Unreleased
- [ ] Honest labels kept: sample data, Replay, sandbox, synthetic fixtures

## Checklist

- [ ] No secrets in code, tests, fixtures, or `VITE_` variables
- [ ] Idempotency preserved: retries return the original order
- [ ] Replay cannot touch live; missing credentials park, never fake a capture
- [ ] No invented prices/allergens; ambiguous matches clarify
- [ ] Buyer/agent text stays untrusted data; no new authority from text
