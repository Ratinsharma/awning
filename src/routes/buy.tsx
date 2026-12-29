import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Frame } from "@/components/frame";
import { Money, ReplayMark } from "@/ui/patterns";
import { askShop, capturePayment, placeOrder } from "@/lib/awning.functions";
import { SAMPLE_ASK } from "@/lib/boards";
import { euros } from "@/lib/money";
import { useShop } from "@/lib/use-shop";
import type { QuoteBody } from "@/lib/shop.server";

export const Route = createFileRoute("/buy")({ component: BuyerPage });

function BuyerPage() {
  const { snapshot, pending, error, apply } = useShop();
  const [query, setQuery] = useState(SAMPLE_ASK);
  const [quote, setQuote] = useState<QuoteBody | null>(null);
  const [note, setNote] = useState("");
  const [orderId, setOrderId] = useState("");
  const [approveUrl, setApproveUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [useAlt, setUseAlt] = useState(false);

  async function ask(alternatives: boolean) {
    setBusy(true);
    setUseAlt(alternatives);
    try {
      const result = await askShop({ data: { query, agentName: "buyer", useAlternatives: alternatives } });
      apply(result.snapshot);
      setQuote(result.quote ?? null);
      setNote(result.summary);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "The shop didn't answer.");
    } finally {
      setBusy(false);
    }
  }

  async function buy() {
    setBusy(true);
    try {
      const result = await placeOrder({ data: { query, agentName: "buyer", useAlternatives: useAlt } });
      apply(result.snapshot);
      setNote(result.summary);
      setOrderId(result.orderId ?? "");
      setApproveUrl(result.approveUrl ?? null);
      setQuote(result.quote ?? quote);
    } finally {
      setBusy(false);
    }
  }

  async function capture() {
    setBusy(true);
    try {
      const result = await capturePayment({ data: { orderId } });
      apply(result.snapshot);
      setNote(result.summary);
      setApproveUrl(result.approveUrl ?? approveUrl);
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

  const wantsAlternative = quote?.issues.some((issue) =>
    issue.resolutionOptions.some((option) => option.action === "SUGGEST_ALTERNATIVE"),
  );

  return (
    <Frame>
      <Stack direction="horizontal" gap={3} align="center" justify="between">
        <Heading level={1}>Buyer</Heading>
        <ReplayMark mode={snapshot.mode} />
      </Stack>
      <Text color="secondary">
        This is an in-app agent, so a judge without an MCP client can still buy. Outside clients use the shop
        endpoint. The intent mandate is signed before the cart.
      </Text>
      <TextArea label="What should the agent ask for?" value={query} onChange={setQuery} rows={4} />
      <Button variant="primary" label={busy ? "Asking…" : "Ask Linden"} isDisabled={busy} onClick={() => void ask(false)} />
      {quote?.intent ? (
        <Text color="secondary" wordBreak="break-all">
          {`Intent mandate ${quote.intent.nutFree ? "nut-free" : "any"} ${
            quote.intent.maxCents != null ? `cap ${euros(quote.intent.maxCents)}` : "no cap"
          } ${quote.intent.signature}`}
        </Text>
      ) : null}
      {quote?.issues.map((issue) => (
        <Banner
          key={`${issue.code}-${issue.message}`}
          status="warning"
          title={issue.userMessage}
          description={`${issue.code}${issue.resolutionOptions.map((option) => ` · ${option.action}`).join("")}`}
        />
      ))}
      {wantsAlternative ? (
        <Button variant="secondary" label="Accept the alternative and ask again" isDisabled={busy} onClick={() => void ask(true)} />
      ) : null}
      {quote?.cart ? (
        <Stack direction="vertical" gap={2}>
          <Text>{quote.cart.lines.map((line) => `${line.qty} × ${line.name}`).join(", ")}</Text>
          <Money cents={quote.cart.totalCents} />
          <Text color="secondary" wordBreak="break-all">{`Cart mandate ${quote.cart.signature}`}</Text>
          <Button variant="primary" label="Place order" isDisabled={busy} onClick={() => void buy()} />
        </Stack>
      ) : null}
      {approveUrl ? (
        <Link href={approveUrl} isExternalLink hasUnderline>
          Approve in PayPal as the Personal sandbox buyer
        </Link>
      ) : null}
      {orderId ? <Button variant="primary" label="Capture" isDisabled={busy} onClick={() => void capture()} /> : null}
      {note ? <Banner status="info" title={note} /> : null}
    </Frame>
  );
}
