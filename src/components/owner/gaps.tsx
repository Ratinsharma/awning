import { useMemo, useState } from "react";
import { Button, Card, EmptyState, Note } from "@/components/bits";
import { euros } from "@/lib/money";
import { addGap } from "@/lib/awning.functions";
import type { GapRow } from "@/lib/shop.server";
import { EU_ALLERGENS, allergenLabel, typicalPriceCents } from "./format";
import type { OwnerCtx } from "./types";

/**
 * "Asked for" inbox. Ranked by asks × a typical board price (labelled as a
 * rough proxy — a gap has no price until the owner sets one).
 *
 * Adding sends the owner's exact price + allergens to addGap; the backend
 * refuses (needs_owner_input) without them and never invents either.
 */
export function GapsTab(ctx: OwnerCtx) {
  const { snapshot } = ctx;
  const [dismissed, setDismissed] = useState<Record<string, "not-for-us" | "later">>({});
  const typical = typicalPriceCents(snapshot.products);
  const open = useMemo(
    () =>
      snapshot.gaps
        .filter((gap) => gap.status === "open" && !dismissed[gap.id])
        .sort((a, b) => b.asks * typical - a.asks * typical || b.asks - a.asks),
    [snapshot.gaps, dismissed, typical],
  );
  const added = snapshot.gaps.filter((gap) => gap.status !== "open");

  return (
    <div className="flex flex-col gap-4">
      <Note>
        Things people asked for that aren't on your board, most valuable first. The rough value is
        asks × {euros(typical)} (a typical board item) — just for ranking, never a suggested price.
        “Later” and “Not for us” only hide an ask on this screen until you refresh; they aren't
        saved yet.
      </Note>
      {open.length === 0 ? (
        Object.keys(dismissed).length > 0 ? (
          <EmptyState title="All asks are put aside on this screen">
            Refresh to bring them back — putting an ask aside isn't saved yet, so the count on the
            tab still includes them.
          </EmptyState>
        ) : (
          <EmptyState title="Nobody's asked for anything missing">
            When a customer asks for something you don't sell, it lands here so you can decide
            whether to add it.
          </EmptyState>
        )
      ) : (
        open.map((gap) => (
          <GapCard
            ctx={ctx}
            key={gap.id}
            gap={gap}
            typical={typical}
            onDismiss={(kind) => {
              setDismissed((prev) => ({ ...prev, [gap.id]: kind }));
              ctx.toast(
                kind === "not-for-us"
                  ? `Marked “${gap.query}” as not for you, on this screen only.`
                  : `Put “${gap.query}” aside for later, on this screen only.`,
                () =>
                  setDismissed((prev) => {
                    const next = { ...prev };
                    delete next[gap.id];
                    return next;
                  }),
              );
            }}
          />
        ))
      )}
      {added.length > 0 ? (
        <Card className="flex flex-col gap-2">
          <h2 className="text-xl">Already added</h2>
          <ul className="list-disc pl-5">
            {added.map((gap) => (
              <li key={gap.id}>
                {gap.query} — asked {gap.asks} {gap.asks === 1 ? "time" : "times"}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}

function GapCard({
  ctx,
  gap,
  typical,
  onDismiss,
}: {
  ctx: OwnerCtx;
  gap: GapRow;
  typical: number;
  onDismiss: (kind: "not-for-us" | "later") => void;
}) {
  const [adding, setAdding] = useState(false);
  const [price, setPrice] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [none, setNone] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function toggle(allergen: string, checked: boolean) {
    setNone(false);
    setSelected((prev) =>
      checked ? [...prev, allergen] : prev.filter((item) => item !== allergen),
    );
  }

  function prepare() {
    const priceCents = Math.round(Number(price.replace(",", ".")) * 100);
    if (!price.trim() || !Number.isFinite(priceCents) || priceCents <= 0) {
      return setError("Enter the price you will charge, like 4.50. We never make one up.");
    }
    if (!none && selected.length === 0) {
      return setError(
        "Tick every allergen it contains, or tick “None of the 14”. If you're not sure, don't add it yet.",
      );
    }
    setError("");
    void (async () => {
      setBusy(true);
      try {
        const result = await ctx.run(() =>
          addGap({ data: { gapId: gap.id, priceCents, allergens: none ? [] : selected } }),
        );
        if (result?.ok) {
          // The card leaves the open list once added, so confirm via toast
          // (a local "ready" message would unmount before it could be read).
          ctx.toast(
            `Added “${gap.query}” at ${euros(priceCents)} — allergens: ${
              none ? "none of the 14" : selected.map(allergenLabel).join(", ")
            }. People who asked can now order it.`,
          );
        } else {
          setError("That didn't go through. Check the price and allergens, then try again.");
        }
      } finally {
        setBusy(false);
      }
    })();
  }

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl">“{gap.query}”</h2>
        <p className="font-semibold">
          {gap.asks} {gap.asks === 1 ? "ask" : "asks"} · roughly {euros(gap.asks * typical)}
        </p>
      </div>
      {!adding ? (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setAdding(true)}>Add it — set price &amp; allergens</Button>
          <Button tone="quiet" onClick={() => onDismiss("later")}>
            Later
          </Button>
          <Button tone="quiet" onClick={() => onDismiss("not-for-us")}>
            Not for us
          </Button>
        </div>
      ) : null}
      {adding ? (
        <form
          className="flex flex-col gap-3 rounded-xl border border-line bg-bg p-3"
          onSubmit={(event) => {
            event.preventDefault();
            prepare();
          }}
        >
          <div>
            <label htmlFor={`gap-price-${gap.id}`} className="mb-1 block font-medium">
              Your price (€) — required
            </label>
            <input
              id={`gap-price-${gap.id}`}
              value={price}
              onChange={(event) => setPrice(event.target.value)}
              inputMode="decimal"
              placeholder="4.50"
              required
              aria-invalid={error ? true : undefined}
              className="field max-w-40"
              aria-describedby={`gap-price-help-${gap.id}`}
            />
            <p id={`gap-price-help-${gap.id}`} className="mt-1 text-sm text-muted">
              Only you set this. Nothing is suggested or filled in for you.
            </p>
          </div>
          <fieldset>
            <legend className="mb-2 font-medium">
              Allergens it contains — tick all that apply
            </legend>
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              {EU_ALLERGENS.map((allergen) => (
                <label
                  key={allergen}
                  className="flex min-h-11 items-center gap-2 rounded-lg px-2 hover:bg-surface"
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(allergen)}
                    onChange={(event) => toggle(allergen, event.target.checked)}
                    className="h-5 w-5 shrink-0"
                  />
                  {allergenLabel(allergen)}
                </label>
              ))}
              <label className="flex min-h-11 items-center gap-2 rounded-lg px-2 font-medium hover:bg-surface">
                <input
                  type="checkbox"
                  checked={none}
                  onChange={(event) => {
                    setNone(event.target.checked);
                    if (event.target.checked) setSelected([]);
                  }}
                  className="h-5 w-5 shrink-0"
                />
                None of the 14
              </label>
            </div>
            <p className="mt-1 text-sm text-muted">
              Not sure? Leave it unadded and check with whoever makes it. Unknown allergens are
              never guessed.
            </p>
          </fieldset>
          {error ? (
            <p role="alert" className="font-medium text-danger">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Adding…" : "Add to board"}
            </Button>
            <Button tone="quiet" disabled={busy} onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </Card>
  );
}
