import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { FileInput } from "@astryxdesign/core/FileInput";
import { Heading } from "@astryxdesign/core/Heading";
import { List } from "@astryxdesign/core/List";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Frame } from "@/components/frame";
import { Approval, BoardLine, GapLine, Money, ReplayMark, TapeLine } from "@/ui/patterns";
import { RESYNC_BOARD } from "@/lib/boards";
import { diffBoard, type DiffLine } from "@/lib/diff";
import { euros } from "@/lib/money";
import { previewPathPrefix } from "@/lib/preview-path-prefix";
import { DEFAULT_RULE_TEXT, ruleLabel } from "@/lib/rules";
import { wrapUntrusted } from "@/lib/untrusted";
import {
  addGap,
  approveOwnerStep,
  askLedger,
  commitBoard,
  connectPayPal,
  disconnectPayPal,
  placeOrder,
  publishShop,
  readBoard,
  refundPayment,
  saveProduct,
  saveShopRules,
  trackPickup,
} from "@/lib/awning.functions";
import { forgetCreds, rememberCreds, useShop } from "@/lib/use-shop";
import type { Action, OrderRow } from "@/lib/shop.server";

export const Route = createFileRoute("/shop")({ component: ShopPage });

function describe(line: DiffLine): string {
  if (line.kind === "price") return `${line.name}: ${euros(line.fromCents)} to ${euros(line.toCents)}`;
  if (line.kind === "sold_out") return `${line.name} is crossed out`;
  if (line.kind === "restocked") return `${line.name} is back`;
  return `Add ${line.name} at ${euros(line.priceCents)}`;
}

function ShopPage() {
  const { snapshot, error, pending, apply } = useShop();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [rules, setRules] = useState(DEFAULT_RULE_TEXT);
  const [diff, setDiff] = useState<DiffLine[] | null>(null);
  const [pendingItems, setPendingItems] = useState<typeof RESYNC_BOARD | null>(null);
  const [question, setQuestion] = useState("What did agents ask for that I don't sell?");
  const [answer, setAnswer] = useState("");
  const [qr, setQr] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);

  const endpoint = useMemo(() => {
    if (typeof window === "undefined") return "/shops/linden/mcp";
    const prefix = previewPathPrefix(window.location.hostname, window.location.pathname) ?? "";
    return `${window.location.origin}${prefix}/shops/linden/mcp`;
  }, []);

  useEffect(() => {
    const styles = getComputedStyle(document.documentElement);
    const ink = styles.getPropertyValue("--color-text-primary").trim();
    const paper = styles.getPropertyValue("--color-background-body").trim();
    void QRCode.toDataURL(endpoint, {
      margin: 1,
      width: 180,
      color: { dark: ink || "#1B1A18", light: paper || "#F7F3EE" },
    }).then(setQr);
  }, [endpoint]);

  async function run(task: () => Promise<Action>) {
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

  async function shrink(file: File) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1280 / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not read that photo.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.82);
  }

  async function onPhoto(files: File | File[] | null) {
    const file = Array.isArray(files) ? files[0] : files;
    setPhoto(file);
    if (!file) return;
    setBusy(true);
    try {
      const dataUrl = await shrink(file);
      const result = await readBoard({ data: { dataUrl } });
      apply(result.snapshot);
      setDiff(result.lines ?? []);
      setPendingItems(result.items ?? null);
      setNote(result.summary);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Could not read that photo.");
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
          <Heading level={1}>{snapshot.shop.name}</Heading>
          <Text color="secondary">Sample café. Edit the board, then go live.</Text>
        </Stack>
        <ReplayMark mode={snapshot.mode} />
      </Stack>
      {note ? <Banner status={snapshot.mode === "replay" ? "warning" : "info"} title={note} /> : null}
      <img src="/boards/opening.jpg" alt="Opening chalkboard for Linden" />
      <Heading level={2}>Board</Heading>
      <Text color="secondary">Prices live here. PayPal only stores the product id.</Text>
      <List hasDividers>
        {snapshot.products.map((product) => (
          <BoardLine
            key={product.id}
            product={product}
            busy={busy}
            onPatch={(patch) => void run(() => saveProduct({ data: patch }))}
          />
        ))}
      </List>
      <Stack direction="horizontal" gap={2} wrap="wrap">
        {snapshot.shop.rules.map((rule) => (
          <Text key={rule.id} color="secondary">
            {ruleLabel(rule)}
          </Text>
        ))}
      </Stack>
      <TextArea label="Rules, in plain language" value={rules} onChange={setRules} rows={4} />
      <Button
        variant="secondary"
        label="Save rules"
        isDisabled={busy}
        onClick={() => void run(() => saveShopRules({ data: { text: rules } }))}
      />
      <FileInput label="Photograph a board" accept="image/*" value={photo} isDisabled={busy} onChange={(files) => void onPhoto(files)} />
      <img src="/boards/resync.jpg" alt="Later chalkboard: scone up, soup crossed out" />
      <Button
        variant="secondary"
        label="Compare the later chalkboard"
        isDisabled={busy}
        onClick={() => {
          setPendingItems(RESYNC_BOARD);
          setDiff(diffBoard(snapshot.products, RESYNC_BOARD));
          setNote("Later board compared. Apply it when the diff looks right.");
        }}
      />
      <Heading level={2}>Go live</Heading>
      <Text color="secondary">
        Keys stay in this browser and in server memory. They are not written to the database. Replay is the honest
        label until a token succeeds.
      </Text>
      <Button variant="primary" label="Go live" isDisabled={busy} onClick={() => void run(() => publishShop())} />
      <Stack direction="horizontal" gap={3} align="center">
        {qr ? <img src={qr} alt="QR code for the Linden agent endpoint" width={112} height={112} /> : null}
        <Stack direction="vertical" gap={1}>
          <Text color="secondary">Agent endpoint</Text>
          <Text wordBreak="break-all">{endpoint}</Text>
        </Stack>
      </Stack>
      <Heading level={2}>Orders</Heading>
      <OwnerQueue
        orders={snapshot.orders}
        busy={busy}
        onApprove={(orderId) => void run(() => approveOwnerStep({ data: { orderId } }))}
      />
      <Button
        variant="secondary"
        label="Propose 12 teas"
        isDisabled={busy}
        onClick={() => void run(() => placeOrder({ data: { query: "12 pots of tea", agentName: "owner" } }))}
      />
      {snapshot.orders.length === 0 ? (
        <Text color="secondary">No orders yet. The buyer and the judge tour create them.</Text>
      ) : (
        <List hasDividers>
          {snapshot.orders.map((order) => (
            <OrderLine key={order.id} order={order} busy={busy} onRun={run} />
          ))}
        </List>
      )}
      <Heading level={2}>Demand gaps</Heading>
      <Text color="secondary">What agents asked for and did not find. One tap adds it and calls create_product.</Text>
      {snapshot.gaps.length === 0 ? <Text color="secondary">No unanswered asks yet.</Text> : null}
      <List hasDividers>
        {snapshot.gaps.map((gap) => (
          <GapLine key={gap.id} gap={gap} busy={busy} onAdd={() => void run(() => addGap({ data: { gapId: gap.id } }))} />
        ))}
      </List>
      <Heading level={2}>Agents</Heading>
      {snapshot.agents.length === 0 ? <Text color="secondary">No agent traffic yet.</Text> : null}
      <List hasDividers>
        {snapshot.agents.map((agent) => (
          <TapeLine
            key={agent.agentName}
            who={agent.agentName}
            what={`${agent.asks} asks · ${agent.blocked} blocked`}
            outcome={`${agent.captured} captured`}
          />
        ))}
      </List>
      <Heading level={2}>Blocked</Heading>
      {snapshot.blocked.length === 0 ? <Text color="secondary">Nothing blocked.</Text> : null}
      <List hasDividers>
        {snapshot.blocked.map((row) => (
          <TapeLine key={row.id} who={row.reason} what={row.notes} outcome={row.createdAt} />
        ))}
      </List>
      <TextInput label="Ask the ledger" value={question} onChange={setQuestion} />
      <Button variant="secondary" label="Ask" isDisabled={busy} onClick={() => void ask()} />
      {answer ? <Text>{answer}</Text> : null}
      <Heading level={2}>PayPal sandbox</Heading>
      <TextInput label="Client ID" value={clientId} onChange={setClientId} autoComplete="off" />
      <TextInput label="Secret" type="password" value={secret} onChange={setSecret} autoComplete="new-password" />
      <Stack direction="horizontal" gap={2} wrap="wrap">
        <Button label="Connect sandbox" isDisabled={busy} onClick={() => void connect()} />
        <Button variant="secondary" label="Use replay" isDisabled={busy} onClick={() => void replay()} />
      </Stack>
      {diff && diff.length > 0 ? (
        <Stack direction="vertical" gap={2}>
          <Heading level={2}>Board diff</Heading>
          <List>
            {diff.map((line) => (
              <TapeLine key={`${line.kind}-${line.name}`} who={line.name} what={describe(line)} />
            ))}
          </List>
          {pendingItems ? (
            <Button variant="primary" label="Apply to the catalog" isDisabled={busy} onClick={() => void applyDiff()} />
          ) : null}
        </Stack>
      ) : null}
    </Frame>
  );

  async function ask() {
    setBusy(true);
    try {
      const result = await askLedger({ data: { question } });
      apply(result.snapshot);
      setAnswer(result.answer ?? result.summary);
      setNote(result.source === "grok" ? "Answered by the model." : "Answered from the ledger.");
    } finally {
      setBusy(false);
    }
  }

  async function connect() {
    const result = await run(() => connectPayPal({ data: { clientId, secret } }));
    if (result?.ok) {
      rememberCreds(clientId, secret);
      setSecret("");
    }
  }

  async function replay() {
    forgetCreds();
    await run(() => disconnectPayPal());
  }

  async function applyDiff() {
    if (!pendingItems) return;
    const result = await run(() => commitBoard({ data: { items: pendingItems } }));
    if (result?.ok) {
      setDiff(result.lines ?? []);
      setPendingItems(null);
    }
  }
}

function OwnerQueue({
  orders,
  busy,
  onApprove,
}: {
  orders: OrderRow[];
  busy: boolean;
  onApprove: (orderId: string) => void;
}) {
  const waiting = orders.filter((order) => order.status === "owner_review" || order.status === "refund_proposed");
  if (waiting.length === 0) return null;
  return (
    <Stack direction="vertical" gap={3}>
      {waiting.map((order) => (
        <Approval
          key={order.id}
          busy={busy}
          title={order.status === "refund_proposed" ? "Refund" : "Over the limit"}
          detail={`${euros(order.totalCents)} · ${order.lines.map((line) => `${line.qty} ${line.name}`).join(", ")}${
            order.blockedRule
              ? ` · Rules check stopped on ${order.blockedRule}.`
              : " · Rules check: a captured order can be refunded."
          }${order.notes ? ` ${wrapUntrusted(order.notes)}` : ""}`}
          onApprove={() => onApprove(order.id)}
        />
      ))}
    </Stack>
  );
}

function OrderLine({
  order,
  busy,
  onRun,
}: {
  order: OrderRow;
  busy: boolean;
  onRun: (task: () => Promise<Action>) => Promise<unknown>;
}) {
  const canSettle = Boolean(order.paypalCaptureId) && (order.status === "captured" || order.status === "tracked");
  return (
    <Stack direction="vertical" gap={2}>
      <TapeLine
        who={euros(order.totalCents)}
        what={`${order.status} · ${order.agentName}${order.blockedRule ? ` · stopped by ${order.blockedRule}` : ""} · ${order.lines
          .map((line) => `${line.qty} ${line.name}`)
          .join(", ")}`}
        outcome={order.mode === "replay" ? "Replay" : "Live"}
      />
      {order.notes ? <Text color="secondary">{order.notes}</Text> : null}
      <Text color="secondary" wordBreak="break-all">
        {`${order.paypalOrderId ?? ""}${order.paypalCaptureId ? ` · ${order.paypalCaptureId}` : ""}${
          order.trackerId ? ` · ${order.trackerId}` : ""
        }${order.cartSignature ? ` · Receipt ${order.cartSignature}` : ""}`}
      </Text>
      {canSettle ? (
        <Stack direction="horizontal" gap={2} wrap="wrap">
          <Button
            variant="secondary"
            label="Add pickup tracking"
            isDisabled={busy}
            onClick={() => void onRun(() => trackPickup({ data: { orderId: order.id } }))}
          />
          <Button
            variant="secondary"
            label="Propose refund"
            isDisabled={busy}
            onClick={() => void onRun(() => refundPayment({ data: { orderId: order.id } }))}
          />
        </Stack>
      ) : null}
      <Money cents={order.totalCents} />
    </Stack>
  );
}
