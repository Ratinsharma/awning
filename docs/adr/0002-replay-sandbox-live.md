# ADR 0002 — Replay, sandbox, and live are separate universes

- Status: Accepted for replay/sandbox; live payments deferred
- Date: 2026-12-27

## Context

The demo must run with zero keys and show a full order loop, including
"capture" and "refund", without moving money or pretending to. The
dangerous failure is mode confusion: a demo action mutating a real
order, a missing-credential fallback quietly becoming a fake capture,
or a Replay id being presented (to a judge, owner, or buyer) as a
PayPal payment. One such confusion destroys trust in every other label.

## Decision

- Every order carries an immutable `mode`: `live` or `replay`
  (DB CHECK in `migrations/0003_phase0.sql`). Mode is set at placement
  from whether sandbox credentials are connected and is never rewritten
  to explain a failure; `attention_reason` carries the explanation.
- Replay is quarantined: demo/Replay orders cannot overwrite live
  orders or refunds, and demo-only functions (restore, rogue-agent
  attack) exist only when demo mode is enabled and still require the
  owner token when one is configured (see `src/lib/owner-gate.ts`).
- Fail closed, never fall back: a live order that cannot reach PayPal
  (missing/disconnected credentials, unverifiable capture) parks in
  `needs_attention`. It is not converted to replay, not marked
  captured, and goods are not released on it. Exit is a deliberate
  retry once the cause is fixed.
- Labels are part of the contract: captures without sandbox keys are
  labelled **Replay** in UI and docs, Linden is labelled sample data,
  and sandbox is never called live. No real payment has ever moved.
- "Live" today means PayPal **sandbox** with pasted sandbox keys.
  Production live payments, per-shop merchant onboarding, and the
  merchant-of-record decision are deferred (README status table).

## Consequences

- The judge tour runs zero-config (`AWNING_DEMO_MODE=1`) with honest
  labels, and connecting sandbox keys upgrades the same loop to real
  sandbox API calls without a code path fork.
- Parking instead of falling back creates `needs_attention` work for a
  human. That is the point: a stuck order with evidence beats a
  silently wrong ledger. See `docs/runbooks/incident-money.md`.
- Mode must be checked in every new money path; a code review that
  touches orders asks "what does this do in replay, in sandbox-live,
  and with credentials disconnected mid-flight?" Regression tests pin
  the quarantine (`src/lib/money-core.test.ts`, owner-gate tests).
- Deferred: a per-shop kill switch (pause ordering, never refunds),
  demo tenant isolation beyond the single sample shop (ADR 0006), and
  a nightly real-sandbox smoke cycle that proves create → approve →
  capture → refund against PayPal rather than Replay.
