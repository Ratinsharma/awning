import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { List } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Frame } from "@/components/frame";
import { Approval, BoardLine, ReplayMark } from "@/ui/patterns";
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
import { wrapUntrusted } from "@/lib/untrusted";
import { useShop } from "@/lib/use-shop";

export const Route = createFileRoute("/judge")({ component: JudgePage });

const CAKE = "Vanilla birthday cake, pickup in 1 hour";

function JudgePage() {
  const { snapshot, pending, error, apply } = useShop();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState<string[]>([]);
  const waiting = snapshot?.orders.find((order) => order.status === "awaiting_approval");
  const refundable = snapshot?.orders.find((order) => order.status === "captured" || order.status === "tracked");
  const approvals =
    snapshot?.orders.filter((order) => order.status === "owner_review" || order.status === "refund_proposed") ?? [];

  async function go<T extends { ok: boolean; summary: string; snapshot: NonNullable<typeof snapshot> }>(
    task: () => Promise<T>,
  ) {
    setBusy(true);
    try {
      const result = await task();
      apply(result.snapshot);
      setNote(result.summary);
      return result;
    } catch (err) {
      setNote(err instanceof Error ? err.message : "That step failed.");
      return null;
    } finally {
      setBusy(false);
    }
  }

  if (pending || !snapshot) {
    return (
      <Frame>
        {error ? <Text color="secondary">{error}</Text> : <Skeleton height="12rem" />}
      </Frame>
    );
  }

  return (
    <Frame>
      <Stack direction="horizontal" gap={3} align="center" justify="between" wrap="wrap">
        <Stack direction="vertical" gap={1}>
          <Text color="accent">Judge tour</Text>
          <Heading level={1}>One loop, on the record.</Heading>
        </Stack>
        <ReplayMark mode={snapshot.mode} />
      </Stack>
      <Text color="secondary">
        Every button calls the same shop the buyer and the MCP endpoint use. Replay ids are not PayPal captures.
        Connect sandbox keys on the shop page first if you want the live path.
      </Text>
      {approvals.map((order) => (
        <Approval
          key={order.id}
          busy={busy}
          title={order.status === "refund_proposed" ? "Refund" : "Over the limit"}
          detail={`${euros(order.totalCents)} · ${order.lines.map((line) => `${line.qty} ${line.name}`).join(", ")}${
            order.blockedRule
              ? ` · Rules check stopped on ${order.blockedRule}.`
              : " · Rules check: a captured order can be refunded."
          }${order.notes ? ` ${wrapUntrusted(order.notes)}` : ""}`}
          onApprove={() => void go(() => approveOwnerStep({ data: { orderId: order.id } }))}
        />
      ))}
      <Heading level={2}>Board</Heading>
      <List hasDividers>
        {snapshot.products.map((product) => (
          <BoardLine key={product.id} product={product} busy={busy} readOnly onPatch={() => undefined} />
        ))}
      </List>
      <img src="/boards/opening.jpg" alt="Opening Linden chalkboard" />
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>1. Sample board</Heading>
        <Button label="Restore Linden" isDisabled={busy} onClick={() => void go(() => restoreShop())} />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>2. A cake with one hour's notice</Heading>
        <Text color="secondary">The rule is in code, not in the prompt.</Text>
        <Button
          variant="secondary"
          label="Ask for the cake"
          isDisabled={busy}
          onClick={() => void go(() => askShop({ data: { query: CAKE, agentName: "judge" } }))}
        />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>3. Publish</Heading>
        <Button variant="secondary" label="Go live" isDisabled={busy} onClick={() => void go(() => publishShop())} />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>4. Ask for what isn't sold</Heading>
        <Text color="secondary">{SAMPLE_ASK}</Text>
        <Button
          label="Ask the agent question"
          isDisabled={busy}
          onClick={() => void go(() => askShop({ data: { query: SAMPLE_ASK, agentName: "judge" } }))}
        />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>5. Add the gap</Heading>
        <Button
          variant="primary"
          label="Add the brownie"
          isDisabled={busy}
          onClick={() => {
            const gap = snapshot.gaps.find((row) => row.status === "open" && row.query.includes("brownie"));
            if (!gap) {
              setNote("Ask first. The brownie gap is not on the ledger yet.");
              return;
            }
            void go(() => addGap({ data: { gapId: gap.id } }));
          }}
        />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>6. Same agent buys</Heading>
        <Text color="secondary">Tea is the alternative for the flat white. The brownie is now on the board.</Text>
        <Button
          label="Place that order"
          isDisabled={busy}
          onClick={() => void go(() => placeOrder({ data: { query: SAMPLE_ASK, agentName: "judge", useAlternatives: true } }))}
        />
        {waiting?.paypalOrderId ? (
          <Text color="secondary" wordBreak="break-all">
            {waiting.paypalOrderId}
          </Text>
        ) : null}
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>7. Capture, track, refund</Heading>
        <Text color="secondary">A refund and an order over the limit wait on the approval card. One tap sends them to PayPal.</Text>
        <Stack direction="horizontal" gap={2} wrap="wrap">
          <Button
            variant="primary"
            label="Capture payment"
            isDisabled={busy || !waiting}
            onClick={() => waiting && void go(() => capturePayment({ data: { orderId: waiting.id } }))}
          />
          <Button
            variant="secondary"
            label="Add tracking"
            isDisabled={busy || !refundable}
            onClick={() => refundable && void go(() => trackPickup({ data: { orderId: refundable.id } }))}
          />
          <Button
            variant="secondary"
            label="Propose refund"
            isDisabled={busy || !refundable}
            onClick={() => refundable && void go(() => refundPayment({ data: { orderId: refundable.id } }))}
          />
          <Button
            variant="secondary"
            label="Propose 12 teas"
            isDisabled={busy}
            onClick={() => void go(() => placeOrder({ data: { query: "12 pots of tea", agentName: "judge" } }))}
          />
        </Stack>
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>8. Rogue agent</Heading>
        <Text color="secondary">A discount code, then a burst. Both should stop on a named rule.</Text>
        <Button
          variant="secondary"
          label="Run the attack"
          isDisabled={busy}
          onClick={() => void go(() => runAttack({ data: { agentName: "rogue" } }))}
        />
      </Stack>
      <Stack direction="vertical" gap={2}>
        <Heading level={2}>9. Photograph the board again</Heading>
        <img src="/boards/resync.jpg" alt="Later Linden chalkboard, soup crossed out" />
        <Button
          variant="secondary"
          label="Compare"
          isDisabled={busy}
          onClick={() => setDiff(diffBoard(snapshot.products, RESYNC_BOARD).map(lineText))}
        />
        {diff.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
        <Button
          label="Apply the later board"
          isDisabled={busy || diff.length === 0}
          onClick={() => void go(() => commitBoard({ data: { items: RESYNC_BOARD } }))}
        />
      </Stack>
      {note ? (
        <Banner
          status={snapshot.mode === "replay" ? "warning" : "info"}
          title={note}
          description={
            snapshot.orders[0]
              ? `Latest ${snapshot.orders[0].status} ${snapshot.orders[0].paypalOrderId ?? ""} ${
                  snapshot.orders[0].paypalCaptureId ?? ""
                } ${euros(snapshot.orders[0].totalCents)}`
              : undefined
          }
        />
      ) : null}
    </Frame>
  );
}

function lineText(line: ReturnType<typeof diffBoard>[number]): string {
  if (line.kind === "price") return `${line.name}: ${euros(line.fromCents)} to ${euros(line.toCents)}`;
  if (line.kind === "sold_out") return `${line.name} sold out`;
  if (line.kind === "restocked") return `${line.name} back`;
  return `${line.name} added at ${euros(line.priceCents)}`;
}
