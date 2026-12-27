import { useState } from "react";
import { ApprovalCard, Button, Card, EmptyState, Note } from "@/components/bits";
import { DataTable } from "@/components/tables";
import { approveOwnerStep, placeOrder, refundPayment, trackPickup } from "@/lib/awning.functions";
import { euros } from "@/lib/money";
import type { OrderRow } from "@/lib/shop.server";
import { approvalCopy, linesText, plainStatus, whenText, whoText } from "./format";
import type { OwnerCtx } from "./types";

const NEEDS_OK = ["owner_review", "refund_proposed", "refund_pending", "needs_attention"];
const PICKUP = ["captured", "tracked"];

export function TodayTab(ctx: OwnerCtx) {
  const { snapshot } = ctx;
  const [busyId, setBusyId] = useState("");
  const [declined, setDeclined] = useState<Record<string, string>>({});
  const waiting = snapshot.orders.filter((order) => NEEDS_OK.includes(order.status));
  const pickup = snapshot.orders.filter((order) => PICKUP.includes(order.status));
  const paidCents = pickup.reduce((sum, order) => sum + order.totalCents, 0);
  const recent = snapshot.orders.slice(0, 8);

  async function act(id: string, task: Parameters<OwnerCtx["run"]>[0]) {
    setBusyId(id);
    try {
      await ctx.run(task);
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Needs your OK" className="flex flex-col gap-3">
        {waiting.length === 0 ? (
          <EmptyState
            title="Nothing needs your OK"
            action={
              <Button
                tone="quiet"
                disabled={busyId !== ""}
                onClick={() =>
                  void act("demo", () =>
                    placeOrder({ data: { query: "12 pots of tea", agentName: "owner" } }),
                  )
                }
              >
                See an example: order 12 teas
              </Button>
            }
          >
            Orders that go past your rules, and refunds, will land here first — one card, one
            decision.
          </EmptyState>
        ) : (
          waiting.map((order) => {
            const copy = approvalCopy(order);
            const declineReason = declined[order.id];
            return (
              <div key={order.id} className="flex flex-col gap-2">
                <ApprovalCard
                  headline={copy.headline}
                  who={`${whoText(order)} · ${whenText(order.createdAt)}`}
                  amountCents={order.totalCents}
                  why={copy.why}
                  consequence={copy.consequence}
                  customerNote={order.notes || undefined}
                  busy={busyId === order.id}
                  onApprove={() =>
                    void act(order.id, () => approveOwnerStep({ data: { orderId: order.id } }))
                  }
                  onEdit={() =>
                    setDeclined((prev) => ({
                      ...prev,
                      [order.id]:
                        "Editing the quantity or pickup time isn't wired up behind the scenes yet, so nothing was changed. Approve as-is, or leave it waiting and sort it with the customer directly.",
                    }))
                  }
                  onDecline={() =>
                    setDeclined((prev) => ({
                      ...prev,
                      [order.id]:
                        "Not sent yet: declining isn't wired up behind the scenes, so this order is still waiting. Approving works; to refuse for now, leave it here and tell the customer directly.",
                    }))
                  }
                  declineNote={declineReason}
                />
              </div>
            );
          })
        )}
      </section>

      <Card className="flex flex-col gap-2">
        <h2 className="text-xl">Money</h2>
        {pickup.length === 0 ? (
          <Note>
            No paid orders yet. When a customer pays, the total and the pickup queue show here.
          </Note>
        ) : (
          <p>
            <strong className="text-2xl">{euros(paidCents)}</strong>{" "}
            <span className="text-muted">
              paid across {pickup.length} {pickup.length === 1 ? "order" : "orders"}
              {snapshot.mode === "replay" ? " (demo money — nothing real has moved)" : ""}
            </span>
          </p>
        )}
      </Card>

      <section aria-label="Pickup queue" className="flex flex-col gap-3">
        <h2 className="text-xl">Pickup queue</h2>
        {pickup.length === 0 ? (
          <Note>Paid orders waiting for collection will appear here.</Note>
        ) : (
          pickup.map((order) => (
            <PickupCard key={order.id} order={order} busy={busyId === order.id} act={act} />
          ))
        )}
      </section>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Recent orders</h2>
        <DataTable
          caption="Recent orders"
          columns={["Order", "Total", "Where it stands", "When"]}
          empty="No orders yet. Customers ordering from the board will show up here."
          rows={recent.map((order) => [
            linesText(order),
            euros(order.totalCents),
            plainStatus(order.status),
            whenText(order.createdAt),
          ])}
        />
      </Card>
    </div>
  );
}

function PickupCard({
  order,
  busy,
  act,
}: {
  order: OrderRow;
  busy: boolean;
  act: (id: string, task: Parameters<OwnerCtx["run"]>[0]) => Promise<void>;
}) {
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-lg font-semibold">{linesText(order)}</p>
        <p className="font-semibold">{euros(order.totalCents)}</p>
      </div>
      <p className="text-muted">
        {plainStatus(order.status)} · {whoText(order)} · {whenText(order.createdAt)}
      </p>
      {order.trackingNumber ? <p>Pickup code: {order.trackingNumber}</p> : null}
      <div className="flex flex-wrap gap-2">
        {order.status === "captured" ? (
          <Button
            tone="quiet"
            disabled={busy}
            onClick={() => void act(order.id, () => trackPickup({ data: { orderId: order.id } }))}
          >
            Mark ready for pickup
          </Button>
        ) : null}
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => void act(order.id, () => refundPayment({ data: { orderId: order.id } }))}
        >
          Ask to refund {euros(order.totalCents)}
        </Button>
      </div>
      <Note>A refund still needs your OK on its own card before any money moves.</Note>
    </Card>
  );
}
