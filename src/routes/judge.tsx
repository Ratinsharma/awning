import { createFileRoute } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { ApprovalCard, Button, Card, ErrorState, Loading, Mode, Note } from "@/components/bits";
import { approvalCopy, linesText, plainStatus, whenText, whoText } from "@/components/owner/format";
import { Shell } from "@/components/shell";
import {
  addGap,
  approveOwnerStep,
  askShop,
  capturePayment,
  commitBoard,
  placeOrder,
  publishShop,
  refundPayment,
  restoreShop,
  runAttack,
  trackPickup,
} from "@/lib/awning.functions";
import { RESYNC_BOARD, SAMPLE_ASK } from "@/lib/boards";
import { diffBoard } from "@/lib/diff";
import { euros } from "@/lib/money";
import { useShop } from "@/lib/use-shop";
import type { Action } from "@/lib/shop.server";

export const Route = createFileRoute("/judge")({ component: JudgePage });

const CAKE = "Vanilla birthday cake, pickup in 1 hour";
const TOTAL_STEPS = 9;

function JudgePage() {
  const { snapshot, pending, error, apply, refresh } = useShop();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Record<number, string>>({});
  const [diff, setDiff] = useState<string[]>([]);
  const waiting = snapshot?.orders.find((order) => order.status === "awaiting_approval");
  const refundable = snapshot?.orders.find(
    (order) => order.status === "captured" || order.status === "tracked",
  );
  const approvals =
    snapshot?.orders.filter((order) =>
      ["owner_review", "refund_proposed", "refund_pending", "needs_attention"].includes(
        order.status,
      ),
    ) ?? [];
  const doneCount = Object.keys(done).length;
  const current = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((step) => !done[step]) ?? TOTAL_STEPS;

  async function go(step: number, task: () => Promise<Action>) {
    setBusy(true);
    try {
      const result = await task();
      apply(result.snapshot);
      setDone((prev) => ({ ...prev, [step]: result.summary }));
      return result;
    } catch (err) {
      setDone((prev) => ({
        ...prev,
        [step]:
          err instanceof Error
            ? err.message
            : "That step failed. Nothing was marked done behind your back.",
      }));
      return null;
    } finally {
      setBusy(false);
    }
  }

  if (!snapshot) {
    return (
      <Shell>
        {error && !pending ? (
          <ErrorState message={error} onRetry={() => void refresh()} />
        ) : (
          <Loading label="Preparing the tour…" />
        )}
      </Shell>
    );
  }

  const latest = snapshot.orders[0];

  return (
    <Shell>
      <div
        role="note"
        className="rounded-xl border border-primary/70 bg-surface-2 px-4 py-3 font-semibold"
      >
        Demo shop —{" "}
        {snapshot.mode === "live"
          ? "PayPal test payments are connected; no real money moves."
          : "no payment account connected, so no real money moves."}{" "}
        Reset any time with step 1.
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-primary">Judge tour</p>
          <h1 className="text-3xl">One loop, on the record.</h1>
        </div>
        <Mode mode={snapshot.mode} />
      </div>
      <Note>
        Every button calls the same shop the buyer page and the assistant endpoint use. Work top to
        bottom; each step says what should happen before you tap, and reports what actually happened
        underneath. Out-of-order taps are allowed — the step explains itself if its setup is
        missing.
      </Note>

      <div>
        <p id="judge-progress-label" className="mb-1 font-medium">
          Progress: {doneCount} of {TOTAL_STEPS} steps tried
          {doneCount === TOTAL_STEPS ? " — tour complete." : ` — next is step ${current}.`}
        </p>
        <div
          role="progressbar"
          aria-labelledby="judge-progress-label"
          aria-valuemin={0}
          aria-valuemax={TOTAL_STEPS}
          aria-valuenow={doneCount}
          className="h-3 overflow-hidden rounded-full border border-line bg-surface"
        >
          <div
            className="h-full bg-primary transition-all"
            style={{ width: `${(doneCount / TOTAL_STEPS) * 100}%` }}
          />
        </div>
        <ol aria-label="Tour steps" className="mt-2 flex flex-wrap gap-1.5">
          {Array.from({ length: TOTAL_STEPS }, (_, index) => index + 1).map((step) => (
            <li
              key={step}
              aria-current={step === current && doneCount < TOTAL_STEPS ? "step" : undefined}
              className={`flex min-h-8 min-w-8 items-center justify-center rounded-full px-2 text-sm ${
                done[step]
                  ? "bg-primary font-bold text-bg"
                  : step === current
                    ? "border border-primary font-bold text-primary"
                    : "border border-line text-muted"
              }`}
            >
              {done[step] ? `✓ ${step}` : step}
            </li>
          ))}
        </ol>
      </div>

      {approvals.length > 0 ? (
        <section aria-label="Waiting for the owner" className="flex flex-col gap-3">
          <h2 className="text-xl">Waiting for the owner</h2>
          {approvals.map((order) => {
            const copy = approvalCopy(order);
            return (
              <ApprovalCard
                key={order.id}
                headline={copy.headline}
                who={`${whoText(order)} · ${whenText(order.createdAt)}`}
                amountCents={order.totalCents}
                why={copy.why}
                consequence={copy.consequence}
                customerNote={order.notes || undefined}
                busy={busy}
                onApprove={() =>
                  void go(7, () => approveOwnerStep({ data: { orderId: order.id } }))
                }
                onDecline={() =>
                  setDone((prev) => ({
                    ...prev,
                    7: "Declining is not wired to a backend yet, so the order is still waiting. That gap is labelled in the owner app too.",
                  }))
                }
              />
            );
          })}
        </section>
      ) : null}

      <img
        src="/boards/opening.jpg"
        alt="Opening Linden chalkboard"
        className="w-full rounded-2xl border border-line"
      />

      <Step
        n={1}
        title="Start from the sample board"
        expected="Linden resets to its opening board, so the rest of the tour is repeatable."
        feedback={done[1]}
        current={current === 1}
      >
        <Button disabled={busy} onClick={() => void go(1, () => restoreShop())}>
          Reset Linden
        </Button>
      </Step>

      <Step
        n={2}
        title="A cake with one hour's notice"
        expected="The 24-hour cake rule is in code, not in a prompt — the ask should be refused or flagged with the rule named."
        feedback={done[2]}
        current={current === 2}
      >
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => void go(2, () => askShop({ data: { query: CAKE, agentName: "judge" } }))}
        >
          Ask for the cake
        </Button>
      </Step>

      <Step
        n={3}
        title="Publish the board"
        expected="The shop goes live for ordering. The pill on the shop and buyer pages flips to Open."
        feedback={done[3]}
        current={current === 3}
      >
        <Button tone="quiet" disabled={busy} onClick={() => void go(3, () => publishShop())}>
          Publish the board
        </Button>
      </Step>

      <Step
        n={4}
        title="Ask for what isn't sold"
        expected="The flat white and brownie aren't on the board. The ask is recorded as demand, and a swap is offered — never silently substituted."
        feedback={done[4]}
        current={current === 4}
      >
        <p className="text-muted">“{SAMPLE_ASK}”</p>
        <Button
          disabled={busy}
          onClick={() =>
            void go(4, () => askShop({ data: { query: SAMPLE_ASK, agentName: "judge" } }))
          }
        >
          Ask the question
        </Button>
      </Step>

      <Step
        n={5}
        title="Owner adds the missing item"
        expected="In the owner app the owner types the price and ticks allergens; the backend refuses without them and never invents either. This demo button passes explicit demo values (€4.50, egg/dairy) so the loop can continue."
        feedback={done[5]}
        current={current === 5}
      >
        <Button
          disabled={busy}
          onClick={() => {
            const gap = snapshot.gaps.find(
              (row) => row.status === "open" && row.query.includes("brownie"),
            );
            if (!gap) {
              setDone((prev) => ({
                ...prev,
                5: "Ask step 4 first — the brownie ask isn't recorded yet.",
              }));
              return;
            }
            void go(5, () => addGap({ data: { gapId: gap.id } }));
          }}
        >
          Add the brownie (demo path)
        </Button>
      </Step>

      <Step
        n={6}
        title="The same customer buys"
        expected="Tea stands in for the flat white only because the swap was accepted. An order is placed and waits for payment approval."
        feedback={done[6]}
        current={current === 6}
      >
        <Button
          disabled={busy}
          onClick={() =>
            void go(6, () =>
              placeOrder({
                data: { query: SAMPLE_ASK, agentName: "judge", useAlternatives: true },
              }),
            )
          }
        >
          Place that order
        </Button>
        {waiting ? (
          <p className="break-all font-mono text-sm text-muted">
            Payment reference: {waiting.paypalOrderId}
          </p>
        ) : null}
      </Step>

      <Step
        n={7}
        title="Pay, pick up, refund, over-limit"
        expected="Payment is confirmed, pickup is marked, then a refund and a 12-tea order each stop on an owner approval card above — money never moves on an assistant's say-so alone."
        feedback={done[7]}
        current={current === 7}
      >
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            disabled={busy || !waiting}
            onClick={() =>
              waiting && void go(7, () => capturePayment({ data: { orderId: waiting.id } }))
            }
          >
            Confirm payment
          </Button>
          <Button
            tone="quiet"
            disabled={busy || !refundable}
            onClick={() =>
              refundable && void go(7, () => trackPickup({ data: { orderId: refundable.id } }))
            }
          >
            Mark ready for pickup
          </Button>
          <Button
            tone="quiet"
            disabled={busy || !refundable}
            onClick={() =>
              refundable && void go(7, () => refundPayment({ data: { orderId: refundable.id } }))
            }
          >
            Ask for a refund
          </Button>
          <Button
            tone="quiet"
            disabled={busy}
            onClick={() =>
              void go(7, () =>
                placeOrder({ data: { query: "12 pots of tea", agentName: "judge" } }),
              )
            }
          >
            Order 12 teas (over the limit)
          </Button>
        </div>
        {!waiting && !refundable ? (
          <Note>Place the order in step 6 first — these buttons wake up when an order exists.</Note>
        ) : null}
      </Step>

      <Step
        n={8}
        title="A rogue assistant tries it on"
        expected="A discount code, then a burst of orders. Both should stop on a named rule, with nothing charged."
        feedback={done[8]}
        current={current === 8}
      >
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => void go(8, () => runAttack({ data: { agentName: "rogue" } }))}
        >
          Run the attack
        </Button>
      </Step>

      <Step
        n={9}
        title="Photograph the board again"
        expected="The later board is compared item by item — scone up, soup sold out — and nothing changes until the owner applies it."
        feedback={done[9]}
        current={current === 9}
      >
        <img
          src="/boards/resync.jpg"
          alt="Later Linden chalkboard, soup crossed out"
          className="w-full rounded-xl border border-line"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            disabled={busy}
            onClick={() => {
              const lines = diffBoard(snapshot.products, RESYNC_BOARD).map(lineText);
              setDiff(lines);
              setDone((prev) => ({
                ...prev,
                9: lines.length ? `Compared: ${lines.join("; ")}.` : "Compared: no changes.",
              }));
            }}
          >
            Compare boards
          </Button>
          <Button
            disabled={busy || diff.length === 0}
            onClick={() => void go(9, () => commitBoard({ data: { items: RESYNC_BOARD } }))}
          >
            Apply the later board
          </Button>
        </div>
        {diff.length > 0 ? (
          <ul className="list-disc pl-5">
            {diff.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </Step>

      <Card className="flex flex-col gap-2">
        <h2 className="text-xl">Where things stand</h2>
        {latest ? (
          <p>
            Latest order: {linesText(latest)} — {euros(latest.totalCents)},{" "}
            {plainStatus(latest.status).toLowerCase()}
            {latest.mode === "replay" ? ", demo money (no real payment moved)" : ", test payment"}.
          </p>
        ) : (
          <Note>No orders yet. Step 6 creates the first one.</Note>
        )}
        <p className="text-muted">
          Board: {snapshot.products.filter((p) => p.available).length} of {snapshot.products.length}{" "}
          items on sale · {snapshot.gaps.filter((gap) => gap.status === "open").length} unanswered
          asks · {approvals.length} waiting for the owner.
        </p>
      </Card>
    </Shell>
  );
}

function Step({
  n,
  title,
  expected,
  feedback,
  current,
  children,
}: {
  n: number;
  title: string;
  expected: string;
  feedback?: string;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <Card className={`flex flex-col gap-3 ${current ? "border-primary/70" : ""}`}>
      <h2 className="text-xl">
        <span className="text-primary">{n}.</span> {title}
        {feedback ? <span className="ml-2 text-base text-ok">✓ tried</span> : null}
      </h2>
      <p className="text-muted">
        <strong className="text-fg">What to notice:</strong> {expected}
      </p>
      {children}
      {feedback ? (
        <p
          role="status"
          aria-live="polite"
          className="rounded-lg border border-line bg-bg px-3 py-2 leading-relaxed"
        >
          <strong>Result:</strong> {feedback}
        </p>
      ) : null}
    </Card>
  );
}

function lineText(line: ReturnType<typeof diffBoard>[number]): string {
  if (line.kind === "price")
    return `${line.name}: ${euros(line.fromCents)} to ${euros(line.toCents)}`;
  if (line.kind === "sold_out") return `${line.name} sold out`;
  if (line.kind === "restocked") return `${line.name} back on the board`;
  return `${line.name} added at ${euros(line.priceCents)}`;
}
