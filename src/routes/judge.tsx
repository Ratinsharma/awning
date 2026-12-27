import { createFileRoute, Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { ApprovalCard, Button, Card, ErrorState, Loading, Mode, Note } from "@/components/bits";
import {
  approvalCopy,
  linesText,
  plainStatus,
  plainSummary,
  whenText,
  whoText,
} from "@/components/owner/format";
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

export const Route = createFileRoute("/judge")({
  component: JudgePage,
  head: () => ({ meta: [{ title: "Judge tour — Awning" }] }),
});

const CAKE = "Vanilla birthday cake, pickup in 1 hour";
const TOTAL_STEPS = 9;

/**
 * Feedback is separate from completion: a step is only "done" when the shop
 * actually responded (including an expected refusal, e.g. the cake rule).
 * Exceptions and missing setup show as "not yet" and never advance progress.
 */
type Feedback = { kind: "done" | "blocked" | "info"; text: string };
type SubStep = "capture" | "pickup" | "refund" | "overLimit";
const SUB_STEPS: { id: SubStep; label: string }[] = [
  { id: "capture", label: "Confirm payment" },
  { id: "pickup", label: "Mark ready for pickup" },
  { id: "refund", label: "Ask for a refund (stops for owner OK)" },
  { id: "overLimit", label: "Order 12 teas (stops for owner OK)" },
];

function JudgePage() {
  const { snapshot, pending, error, apply, refresh } = useShop();
  const [busyAction, setBusyAction] = useState("");
  const busy = busyAction !== "";
  const [doneSteps, setDoneSteps] = useState<ReadonlySet<number>>(new Set());
  const [feedback, setFeedback] = useState<Record<number, Feedback>>({});
  const [subDone, setSubDone] = useState<ReadonlySet<SubStep>>(new Set());
  const [diff, setDiff] = useState<string[]>([]);
  const [compared, setCompared] = useState(false);
  const waiting = snapshot?.orders.find((order) => order.status === "awaiting_approval");
  const captured = snapshot?.orders.find((order) => order.status === "captured");
  const tracked = snapshot?.orders.find((order) => order.status === "tracked");
  const refundable = captured ?? tracked;
  const approvals =
    snapshot?.orders.filter((order) =>
      ["owner_review", "refund_proposed", "refund_pending", "needs_attention"].includes(
        order.status,
      ),
    ) ?? [];
  const doneCount = doneSteps.size;
  const current = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((step) => !doneSteps.has(step)) ?? TOTAL_STEPS;

  function say(step: number, kind: Feedback["kind"], text: string) {
    setFeedback((prev) => ({ ...prev, [step]: { kind, text } }));
  }

  function markDone(step: number) {
    setDoneSteps((prev) => new Set(prev).add(step));
  }

  /**
   * Run one tour action. `complete` decides whether this response finishes
   * the step (step 7 finishes only when all four sub-steps are done, step 9
   * only on Apply — Compare alone is not completion).
   */
  async function go(
    step: number,
    action: string,
    task: () => Promise<Action>,
    complete: boolean | ((result: Action) => boolean) = true,
  ) {
    setBusyAction(action);
    try {
      const result = await task();
      apply(result.snapshot);
      say(step, "done", result.summary);
      if (typeof complete === "function" ? complete(result) : complete) markDone(step);
      return result;
    } catch (err) {
      say(
        step,
        "blocked",
        err instanceof Error
          ? err.message
          : "That step failed. Nothing was marked done behind your back.",
      );
      return null;
    } finally {
      setBusyAction("");
    }
  }

  async function goSub(sub: SubStep, task: () => Promise<Action>) {
    const result = await go(7, sub, task, false);
    if (!result) return;
    const next = new Set(subDone).add(sub);
    setSubDone(next);
    if (SUB_STEPS.every((item) => next.has(item.id))) {
      markDone(7);
      say(
        7,
        "done",
        `${result.summary} All four parts of step 7 are done — approve the waiting cards above to finish the money loop.`,
      );
    }
  }

  if (!snapshot) {
    return (
      <Shell>
        {error && !pending ? (
          <ErrorState
            message={plainSummary(error)}
            onRetry={() => void refresh()}
            retrying={pending}
          />
        ) : (
          <Loading label="Preparing the tour…" heading="Judge tour" />
        )}
      </Shell>
    );
  }

  const latest = snapshot.orders[0];
  const brownieOnBoard = snapshot.products.some((product) =>
    product.name.toLowerCase().includes("brownie"),
  );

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
        Reset any time with step 1 — that also clears the tour progress below.
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-primary">Judge tour</p>
          <h1 className="text-3xl">One loop, on the record.</h1>
          <p className="text-muted">
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={pending}
              aria-busy={pending || undefined}
              className="min-h-11 rounded-lg px-1 font-medium text-primary underline disabled:opacity-60"
            >
              {pending ? "Refreshing…" : "Refresh shop state"}
            </button>
          </p>
        </div>
        <Mode mode={snapshot.mode} />
      </div>
      {error ? (
        <ErrorState
          title="Couldn't refresh — showing the last checked state"
          message={plainSummary(error)}
          onRetry={() => void refresh()}
          retrying={pending}
        />
      ) : null}
      <Note>
        Every button calls the same shop the buyer page and the assistant endpoint use. Work top to
        bottom; each step says what should happen before you tap, and reports what actually happened
        underneath. Out-of-order taps are allowed — the step explains itself if its setup is
        missing, and only counts as done when the shop actually responds.
      </Note>

      <div>
        <p id="judge-progress-label" className="mb-1 font-medium">
          Progress: {doneCount} of {TOTAL_STEPS} steps done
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
              aria-label={`Step ${step}${doneSteps.has(step) ? ", done" : step === current ? ", next" : ""}`}
              className={`flex min-h-8 min-w-8 items-center justify-center rounded-full px-2 text-sm ${
                doneSteps.has(step)
                  ? "bg-primary font-bold text-bg"
                  : step === current
                    ? "border border-primary font-bold text-primary"
                    : "border border-line text-muted"
              }`}
            >
              <span aria-hidden>{doneSteps.has(step) ? `✓ ${step}` : step}</span>
            </li>
          ))}
        </ol>
      </div>

      {approvals.length > 0 ? (
        <section
          id="judge-approvals"
          aria-label="Waiting for the owner"
          className="flex flex-col gap-3"
        >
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
                working={busyAction === `approve-${order.id}`}
                onApprove={() =>
                  void go(
                    7,
                    `approve-${order.id}`,
                    () => approveOwnerStep({ data: { orderId: order.id } }),
                    false,
                  )
                }
                declineUnavailable="In the judge tour, approve to continue the loop; declining works in the owner Today tab."
              />
            );
          })}
        </section>
      ) : null}

      <img
        src="/boards/opening.jpg"
        alt="Opening Linden chalkboard"
        width={1200}
        height={1600}
        loading="lazy"
        decoding="async"
        className="mx-auto w-full max-w-md rounded-2xl border border-line"
      />

      <Step
        n={1}
        title="Start from the sample board"
        expected="Linden resets to its opening board and the tour progress clears, so the rest of the tour is repeatable."
        feedback={feedback[1]}
        done={doneSteps.has(1)}
        current={current === 1}
      >
        <Button
          disabled={busy}
          aria-busy={busyAction === "reset" || undefined}
          onClick={() =>
            void (async () => {
              const result = await go(1, "reset", () => restoreShop(), false);
              if (!result) return;
              // A reset shop with stale ticks would lie about the tour state.
              setDoneSteps(new Set([1]));
              setSubDone(new Set());
              setDiff([]);
              setCompared(false);
              setFeedback({ 1: { kind: "done", text: result.summary } });
            })()
          }
        >
          {busyAction === "reset" ? "Resetting…" : "Reset Linden"}
        </Button>
      </Step>

      <Step
        n={2}
        title="A cake with one hour's notice"
        expected="The 24-hour cake rule is in code, not in a prompt — the ask should be refused or flagged with the rule named. That refusal is the step working, so it counts as done."
        feedback={feedback[2]}
        done={doneSteps.has(2)}
        current={current === 2}
      >
        <Button
          tone="quiet"
          disabled={busy}
          aria-busy={busyAction === "cake" || undefined}
          onClick={() =>
            void go(2, "cake", () => askShop({ data: { query: CAKE, agentName: "judge" } }))
          }
        >
          {busyAction === "cake" ? "Asking…" : "Ask for the cake"}
        </Button>
      </Step>

      <Step
        n={3}
        title="Publish the board"
        expected="The shop goes live for ordering. The pill on the shop and buyer pages flips to Open."
        feedback={feedback[3]}
        done={doneSteps.has(3)}
        current={current === 3}
      >
        <Button
          tone="quiet"
          disabled={busy}
          aria-busy={busyAction === "publish" || undefined}
          onClick={() => void go(3, "publish", () => publishShop())}
        >
          {busyAction === "publish"
            ? "Publishing…"
            : snapshot.shop.live
              ? "Publish the board again"
              : "Publish the board"}
        </Button>
      </Step>

      <Step
        n={4}
        title="Ask for what isn't sold"
        expected="The flat white and brownie aren't on the board. The ask is recorded as demand, and a swap is offered — never silently substituted."
        feedback={feedback[4]}
        done={doneSteps.has(4)}
        current={current === 4}
      >
        <p className="text-muted">“{SAMPLE_ASK}”</p>
        <Button
          disabled={busy}
          aria-busy={busyAction === "ask" || undefined}
          onClick={() =>
            void go(4, "ask", () => askShop({ data: { query: SAMPLE_ASK, agentName: "judge" } }))
          }
        >
          {busyAction === "ask" ? "Asking…" : "Ask the question"}
        </Button>
      </Step>

      <Step
        n={5}
        title="Owner adds the missing item"
        expected="In the owner app the owner types the price and ticks allergens; the backend refuses without them and never invents either. This demo button passes explicit demo values (€4.50, egg/dairy) so the loop can continue."
        feedback={feedback[5]}
        done={doneSteps.has(5)}
        current={current === 5}
      >
        <Button
          disabled={busy}
          aria-busy={busyAction === "add-gap" || undefined}
          onClick={() => {
            if (brownieOnBoard) {
              say(5, "done", "The brownie is already on the board, so there is nothing to add.");
              markDone(5);
              return;
            }
            const gap = snapshot.gaps.find(
              (row) => row.status === "open" && row.query.includes("brownie"),
            );
            if (!gap) {
              say(5, "blocked", "Ask step 4 first — the brownie ask isn't recorded yet.");
              return;
            }
            void go(5, "add-gap", () => addGap({ data: { gapId: gap.id } }));
          }}
        >
          {busyAction === "add-gap" ? "Adding…" : "Add the brownie (demo path)"}
        </Button>
      </Step>

      <Step
        n={6}
        title="The same customer buys"
        expected="Tea stands in for the flat white only because the swap was accepted. An order is placed and waits for payment approval."
        feedback={feedback[6]}
        done={doneSteps.has(6)}
        current={current === 6}
      >
        <Button
          disabled={busy}
          aria-busy={busyAction === "place" || undefined}
          onClick={() =>
            void go(6, "place", () =>
              placeOrder({
                data: { query: SAMPLE_ASK, agentName: "judge", useAlternatives: true },
              }),
            )
          }
        >
          {busyAction === "place"
            ? "Placing order…"
            : waiting
              ? "Place that order again"
              : "Place that order"}
        </Button>
        {waiting ? (
          <p className="break-all font-mono text-sm text-muted">
            Payment reference: {waiting.paypalOrderId ?? "demo order — no PayPal reference"}
          </p>
        ) : null}
      </Step>

      <Step
        n={7}
        title="Pay, pick up, refund, over-limit"
        expected="Work left to right: payment is confirmed, pickup is marked, then a refund and a 12-tea order each stop on an owner approval card — money never moves on an assistant's say-so alone. The step counts as done when all four parts are done."
        feedback={feedback[7]}
        done={doneSteps.has(7)}
        current={current === 7}
      >
        <ol aria-label="Step 7 parts" className="flex flex-col gap-1">
          {SUB_STEPS.map((item) => (
            <li key={item.id} className={subDone.has(item.id) ? "font-medium" : "text-muted"}>
              <span aria-hidden>{subDone.has(item.id) ? "✓ " : "○ "}</span>
              {item.label}
              {subDone.has(item.id) ? <span className="sr-only"> (done)</span> : null}
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            disabled={busy || !waiting}
            aria-busy={busyAction === "capture" || undefined}
            onClick={() =>
              waiting &&
              void goSub("capture", () => capturePayment({ data: { orderId: waiting.id } }))
            }
          >
            {busyAction === "capture" ? "Confirming…" : "Confirm payment"}
          </Button>
          <Button
            tone="quiet"
            disabled={busy || !captured}
            aria-describedby={!captured && !subDone.has("pickup") ? "step7-pickup-help" : undefined}
            aria-busy={busyAction === "pickup" || undefined}
            onClick={() =>
              captured &&
              void goSub("pickup", () => trackPickup({ data: { orderId: captured.id } }))
            }
          >
            {busyAction === "pickup" ? "Marking…" : "Mark ready for pickup"}
          </Button>
          <Button
            tone="quiet"
            disabled={busy || !tracked}
            aria-describedby={!tracked && !subDone.has("refund") ? "step7-refund-help" : undefined}
            aria-busy={busyAction === "refund" || undefined}
            onClick={() =>
              tracked &&
              void goSub("refund", () => refundPayment({ data: { orderId: tracked.id } }))
            }
          >
            {busyAction === "refund" ? "Asking…" : "Ask for a refund"}
          </Button>
          <Button
            tone="quiet"
            disabled={busy}
            aria-busy={busyAction === "overLimit" || undefined}
            onClick={() =>
              void goSub("overLimit", () =>
                placeOrder({ data: { query: "12 pots of tea", agentName: "judge" } }),
              )
            }
          >
            {busyAction === "overLimit" ? "Ordering…" : "Order 12 teas (over the limit)"}
          </Button>
        </div>
        {!waiting && !refundable && !subDone.has("capture") ? (
          <Note>Place the order in step 6 first — these buttons wake up when an order exists.</Note>
        ) : null}
        {!captured && !subDone.has("pickup") && (waiting || refundable) ? (
          <p id="step7-pickup-help" className="text-sm text-muted">
            “Mark ready for pickup” wakes up after payment is confirmed.
          </p>
        ) : null}
        {!tracked && !subDone.has("refund") && refundable ? (
          <p id="step7-refund-help" className="text-sm text-muted">
            “Ask for a refund” wakes up after pickup is marked, so the refund can't strand the
            pickup part of this step.
          </p>
        ) : null}
        {approvals.length > 0 ? (
          <p>
            <a
              href="#judge-approvals"
              className="inline-flex min-h-11 items-center font-semibold text-primary underline"
            >
              Jump to the {approvals.length} approval {approvals.length === 1 ? "card" : "cards"}{" "}
              waiting above ↑
            </a>
          </p>
        ) : null}
      </Step>

      <Step
        n={8}
        title="A rogue assistant tries it on"
        expected="A discount code, then a burst of orders. Both should stop on a named rule, with nothing charged."
        feedback={feedback[8]}
        done={doneSteps.has(8)}
        current={current === 8}
      >
        <Button
          tone="quiet"
          disabled={busy}
          aria-busy={busyAction === "attack" || undefined}
          onClick={() => void go(8, "attack", () => runAttack({ data: { agentName: "rogue" } }))}
        >
          {busyAction === "attack" ? "Running…" : "Run the attack"}
        </Button>
      </Step>

      <Step
        n={9}
        title="Photograph the board again"
        expected="The later board is compared item by item — scone up, soup sold out — and nothing changes until the owner applies it. Comparing alone doesn't finish the step; applying does."
        feedback={feedback[9]}
        done={doneSteps.has(9)}
        current={current === 9}
      >
        <img
          src="/boards/resync.jpg"
          alt="Later Linden chalkboard, soup crossed out"
          width={1200}
          height={1600}
          loading="lazy"
          decoding="async"
          className="mx-auto w-full max-w-md rounded-xl border border-line"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            disabled={busy}
            onClick={() => {
              const lines = diffBoard(snapshot.products, RESYNC_BOARD).map(lineText);
              setDiff(lines);
              setCompared(true);
              say(
                9,
                "info",
                lines.length
                  ? `Compared: ${lines.join("; ")}. Nothing is applied yet — tap Apply to finish.`
                  : "Compared: no changes. Applying will still confirm the board matches.",
              );
            }}
          >
            Compare boards
          </Button>
          <Button
            disabled={busy || !compared}
            aria-describedby={!compared ? "step9-apply-help" : undefined}
            aria-busy={busyAction === "apply-board" || undefined}
            onClick={() =>
              void (async () => {
                // Re-diff at apply time: the board may have moved since Compare.
                const fresh = diffBoard(snapshot.products, RESYNC_BOARD).map(lineText);
                if (JSON.stringify(fresh) !== JSON.stringify(diff)) {
                  setDiff(fresh);
                  setCompared(true);
                  say(
                    9,
                    "info",
                    fresh.length
                      ? `The board changed since that compare. Updated changes: ${fresh.join("; ")}. Check them, then tap Apply again.`
                      : "The board changed since that compare and now matches the later board. Tap Apply to confirm.",
                  );
                  return;
                }
                await go(9, "apply-board", () => commitBoard({ data: { items: RESYNC_BOARD } }));
              })()
            }
          >
            {busyAction === "apply-board" ? "Applying…" : "Apply the later board"}
          </Button>
        </div>
        {!compared ? (
          <p id="step9-apply-help" className="text-sm text-muted">
            Compare first — Apply wakes up once the changes are listed.
          </p>
        ) : diff.length === 0 ? (
          <p className="text-muted">No changes — the board already matches the later board.</p>
        ) : (
          <ul className="list-disc pl-5">
            {diff.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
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
        {doneCount === TOTAL_STEPS ? (
          <nav aria-label="After the tour" className="flex flex-col gap-2 sm:flex-row">
            <Link
              to="/shop"
              className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-primary px-4 font-semibold text-bg hover:opacity-90"
            >
              Open the shop (owner)
            </Link>
            <Link
              to="/buy"
              className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg border border-line px-4 font-medium text-fg"
            >
              See the board (buyer)
            </Link>
          </nav>
        ) : null}
      </Card>
    </Shell>
  );
}

function Step({
  n,
  title,
  expected,
  feedback,
  done,
  current,
  children,
}: {
  n: number;
  title: string;
  expected: string;
  feedback?: Feedback;
  done: boolean;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <Card className={`flex flex-col gap-3 ${current && !done ? "border-primary/70" : ""}`}>
      <h2 className="text-xl">
        <span className="text-primary">{n}.</span> {title}
        {done ? <span className="ml-2 text-base text-ok">✓ done</span> : null}
      </h2>
      <p className="text-muted">
        <strong className="text-fg">What to notice:</strong> {expected}
      </p>
      {children}
      {feedback ? (
        <p
          role="status"
          aria-live="polite"
          className={`rounded-lg border bg-bg px-3 py-2 leading-relaxed ${
            feedback.kind === "blocked" ? "border-danger/70" : "border-line"
          }`}
        >
          <strong>
            {feedback.kind === "blocked"
              ? "Not yet: "
              : feedback.kind === "info"
                ? "So far: "
                : "Result: "}
          </strong>
          {feedback.text}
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
  if (line.kind === "removed") return `${line.name} erased — stops selling`;
  return `${line.name} added at ${euros(line.priceCents)}`;
}
