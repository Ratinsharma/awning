import { useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Item } from "@astryxdesign/core/Item";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { euros } from "@/lib/money";
import type { GapRow, ProductRow } from "@/lib/shop.server";

const APPROVAL_STEPS = ["AI proposes", "Rules check", "Owner approves", "PayPal confirms"] as const;

export function Money({ cents }: { cents: number }) {
  return (
    <Text weight="medium" hasTabularNumbers>
      {euros(cents)}
    </Text>
  );
}

export function ReplayMark({ mode }: { mode: "live" | "replay" }) {
  if (mode === "replay") return <Badge variant="warning" label="Replay" />;
  return <Badge variant="success" label="Live" />;
}

export function Approval({
  title,
  detail,
  busy,
  onApprove,
}: {
  title: string;
  detail: string;
  busy: boolean;
  onApprove: () => void;
}) {
  return (
    <Stack direction="vertical" gap={3}>
      <Stack direction="horizontal" gap={2} wrap="wrap">
        {APPROVAL_STEPS.map((step, index) => (
          <Badge key={step} variant={index === 2 ? "orange" : "neutral"} label={`${index + 1}. ${step}`} />
        ))}
      </Stack>
      <Heading level={2}>{title}</Heading>
      <Text>{detail}</Text>
      <Button variant="primary" label={busy ? "Approving…" : "Approve"} isDisabled={busy} onClick={onApprove} />
    </Stack>
  );
}

type ProductPatch = {
  id: string;
  name?: string;
  priceCents?: number;
  leadHours?: number;
  stock?: number;
  available?: boolean;
};

export function BoardLine({
  product,
  busy,
  readOnly = false,
  onPatch,
}: {
  product: ProductRow;
  busy: boolean;
  readOnly?: boolean;
  onPatch: (patch: ProductPatch) => void;
}) {
  const [name, setName] = useState(product.name);
  const [price, setPrice] = useState(String(product.priceCents / 100));
  const [lead, setLead] = useState(String(product.leadHours));
  const [stock, setStock] = useState(String(product.stock));

  useEffect(() => {
    setName(product.name);
    setPrice(String(product.priceCents / 100));
    setLead(String(product.leadHours));
    setStock(String(product.stock));
  }, [product]);

  const state = product.available ? "On board" : "Crossed out";
  const allergens = product.allergens.length > 0 ? product.allergens.join(", ") : "No allergens";

  return (
    <Item
      as="li"
      align="start"
      label={product.name}
      description={
        <Stack direction="vertical" gap={2}>
          <Text color="secondary">{`${state}. ${allergens}`}</Text>
          {readOnly ? null : (
            <Stack direction="vertical" gap={2}>
              <TextInput
                label="Name"
                value={name}
                onChange={setName}
                isDisabled={busy}
                onBlur={() => {
                  if (name !== product.name) onPatch({ id: product.id, name });
                }}
              />
              <TextInput
                label="Price EUR"
                value={price}
                inputMode="decimal"
                onChange={setPrice}
                isDisabled={busy}
                onBlur={() => {
                  const cents = Math.round(Number(price) * 100);
                  if (Number.isFinite(cents) && cents !== product.priceCents) onPatch({ id: product.id, priceCents: cents });
                }}
              />
              <TextInput
                label="Hours"
                value={lead}
                inputMode="numeric"
                onChange={setLead}
                isDisabled={busy}
                onBlur={() => {
                  const next = Number(lead);
                  if (Number.isFinite(next) && next !== product.leadHours) onPatch({ id: product.id, leadHours: next });
                }}
              />
              <TextInput
                label="Stock"
                value={stock}
                inputMode="numeric"
                onChange={setStock}
                isDisabled={busy}
                onBlur={() => {
                  const next = Number(stock);
                  if (Number.isFinite(next) && next !== product.stock) onPatch({ id: product.id, stock: next });
                }}
              />
              <Button
                variant="secondary"
                label={state}
                isDisabled={busy}
                onClick={() => onPatch({ id: product.id, available: !product.available })}
              />
            </Stack>
          )}
          {product.paypalProductId ? (
            <Text color="secondary" wordBreak="break-all">
              {product.paypalProductId}
            </Text>
          ) : null}
        </Stack>
      }
      endContent={<Money cents={product.priceCents} />}
    />
  );
}

export function GapLine({ gap, busy, onAdd }: { gap: GapRow; busy: boolean; onAdd: () => void }) {
  const filled = gap.status === "filled";
  return (
    <Item
      as="li"
      label={gap.query}
      description={<Text color="secondary">{`${gap.asks} asks · ${gap.status}`}</Text>}
      endContent={
        <Button
          variant={filled ? "ghost" : "primary"}
          label={filled ? "Added" : "Add"}
          isDisabled={busy || filled}
          onClick={onAdd}
        />
      }
    />
  );
}

export function TapeLine({ who, what, outcome }: { who: string; what: string; outcome?: string }) {
  return (
    <Item
      as="li"
      label={who}
      description={<Text color="secondary">{what}</Text>}
      endContent={outcome ? <Badge variant="neutral" label={outcome} /> : undefined}
    />
  );
}
