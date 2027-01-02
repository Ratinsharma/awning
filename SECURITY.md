# Security policy

Awning moves money — today only PayPal **sandbox** money, with a sample shop. The policies below are written for that reality and tighten as live payments approach. No real payment has ever moved through Awning, and nothing here should be read as a claim that it is production-ready.

## Reporting a vulnerability

Please report privately, not in a public issue:

- Preferred: GitHub private vulnerability reporting on this repository (**Security → Report a vulnerability**).
- Include: what you did, what happened, what should have happened, and the smallest reproduction you have. A `curl` transcript against a local demo-mode instance is ideal.

You can expect an acknowledgement within a few days. There is no bug bounty. Please give a reasonable window to fix before public disclosure; credit is offered in the fix commit unless you prefer otherwise.

Especially in scope — these are the invariants Awning exists to keep:

- Any unauthenticated or wrongly-authenticated owner action (prices, rules, approvals, refunds, board changes) outside demo mode.
- Duplicate orders or duplicate PayPal captures/refunds from retries, replays, or concurrent calls.
- A Replay/demo order mutating a live order or refund, or an order marked captured when no capture happened.
- Amount, currency, or merchant mismatches being accepted on capture or refund.
- Buyer-agent text escaping its untrusted-input fencing to trigger tools or owner actions.
- Secrets leaking into the client bundle, logs, database, or repository.

Out of scope: the sample shop's data (it is public sample data), denial of service against a demo deployment, and issues in third-party services (PayPal, the vision model provider) themselves.

## Supported versions

Pre-1.0: only the latest commit on the default branch is supported. There are no backported fixes for older commits. Pin a commit if you deploy, and update to take fixes.

## Demo mode warning

`AWNING_DEMO_MODE=1` (exactly `1`; `true` does not enable it) exists so the judge tour runs with zero setup. With demo mode on and **no** owner token set, owner actions on the sample shop are open to anyone. With demo mode on **and** a token set, demo-only functions (restore, rogue-agent attack) are enabled but still require the token.

- Anyone who can reach a tokenless demo-mode deployment can act as that shop's owner: change prices and rules, approve orders, propose and approve refunds, reset the board.
- Never enable demo mode on a deployment that holds real shop data, real customer data, or connected PayPal credentials (even sandbox credentials you care about).
- Demo mode is not a staging mode. For anything beyond a local or throwaway demo, leave `AWNING_DEMO_MODE` unset and set `AWNING_OWNER_TOKEN`.
- Fail-closed defaults: production with neither token nor demo mode denies owner actions to everyone. Local non-production with neither runs in an implicit demo mode (open) — convenient locally, and exactly why a token must be set before deploying anywhere.

## Owner token guidance

`AWNING_OWNER_TOKEN` is the shared secret authorising owner-only actions when demo mode is off. It is a Phase 0 gate, not full RBAC — treat it with the care a single all-powerful credential deserves.

- Generate a long random value: `openssl rand -hex 32` (or equivalent). Never use a word, a date, or a value reused from another service. Values shorter than 16 characters are rejected and owner functions stay locked.
- Present it via the `x-awning-owner-token` header, a `Bearer` token, or the `awning_owner` cookie. Treat every place it is stored (password manager, host settings) as owner-equivalent access.
- Set it only in the server environment (host settings or shell). Never commit it, never put it in a `VITE_`-prefixed variable (those are baked into the public browser bundle), never paste it into client code, issues, or screenshots.
- Share it with as few people and systems as possible; anyone holding it is the owner.
- Rotate by changing the value and restarting. The old value stops working immediately. Rotate at once if it may have leaked — including via logs or a screen share.
- Serve the app over HTTPS anywhere the token travels; on plain HTTP it can be read in transit.

## Secrets handling today

- PayPal sandbox Client ID/Secret are pasted on the shop's Sandbox tab and kept in browser session storage and server process memory only — not in the database, environment, or repository. Process memory means every visitor of that process shares the connected sandbox merchant; another reason demo deployments must stay throwaway.
- `DATABASE_URL`, `XAI_API_KEY`, `BETTER_AUTH_SECRET`, and the auth-broker client secret are server-environment secrets. See [.env.example](.env.example) for the full list and which variables are public (`VITE_`-prefixed).
- Card data never touches Awning: approval happens on PayPal's hosted pages. Any future direct-card feature would require re-scoping before it ships.

## Known limitations (Phase 0)

Stated plainly so nobody has to discover them: single sample shop (no multi-tenancy or row-level security), owner-token gate instead of full RBAC, no KMS envelope encryption for credentials, no PayPal webhooks yet, no append-only ledger or reconciliation yet. Each is on the deferred list in [docs/detail.md](docs/detail.md).

More, each pinned by a labelled known-gap fixture in `evals/` rather than hidden:

- **Spend cap comes from the buyer's own text.** `spendCapCents` parses "under €X" from the query and the server signs it; there is no externally mandated cap an agent cannot raise by typing a bigger number (injection inj-015). Signed spend mandates are deferred (ADR 0005).
- **Allergen coverage is narrow.** Only nut-free phrasing in recognised forms (`nut-free`, `no nuts`) gates an order; "without nuts", "nut allergy", gluten-free and dairy-free modifiers, and unknown allergen data do not block (match-066…070, inj-021…024). Unknown must mean "ask the shop" before real food is sold.
- **Rules compiler can silently half-compile.** Unsupported owner sentences compile to fewer or no rules with no unparsed signal (rules-034, rules-041). Owners must check the compiled chips; the read-back fix is deferred.
- **Discount policy keys off notes text.** Synonyms and obfuscations ("50 percent off", "half price", "d1scount") bypass the regex; they are allowed at full price today, but no future discount feature may inherit notes-text enforcement (inj-009…012).
- **Vision extraction is unvalidated against real photos.** Synthetic parser fixtures only; negative/zero/absurd prices and model-invented allergens currently pass the parser (vision-012…015), and erased board items do not appear in the diff (vision-017). Owner confirmation of every diff is the control.
- **MCP CORS is an exact-origin allowlist.** `src/lib/mcp.server.ts` sets `access-control-allow-origin` only when `AWNING_CORS_ORIGINS` has a comma-separated entry that is `*` or equals the request `Origin`. Unset sends no `Allow-Origin`. It is not a hardcoded wildcard. The rest of the MCP surface is still thin: per-IP in-memory rate limiting (single instance), self-asserted agent names, and `order_status` authorised by unguessable id alone (ADR 0005).
- **Signing-key fallback is public.** Without `AWNING_SIGNING_KEY`, cart/intent signatures use a labelled DEV-ONLY key and prove nothing. Set a real key on any real deployment.
- **No backup/restore proof, retention automation, or DSAR tooling yet.** See `docs/runbooks/backup-restore.md` and `docs/data-map.md`.

Threat model: [docs/threat-model.md](docs/threat-model.md) (STRIDE per
surface, residuals named). Money-incident procedure:
[docs/runbooks/incident-money.md](docs/runbooks/incident-money.md).
Attack regressions: `evals/injection.json`, run via
`node --experimental-strip-types --test src/lib/evals.test.ts`.
