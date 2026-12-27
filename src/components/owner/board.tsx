import { useState } from "react";
import { Button, Card, Chip, EmptyState, Note } from "@/components/bits";
import { RESYNC_BOARD } from "@/lib/boards";
import { diffBoard, type BoardItem, type DiffLine } from "@/lib/diff";
import { commitBoard, readBoard, saveProduct, saveShopRules } from "@/lib/awning.functions";
import { euros } from "@/lib/money";
import { DEFAULT_RULE_TEXT, ruleLabel } from "@/lib/rules";
import type { ProductRow } from "@/lib/shop.server";
import { allergensText } from "./format";
import type { OwnerCtx } from "./types";

function describe(line: DiffLine): string {
  if (line.kind === "price")
    return `${line.name}: ${euros(line.fromCents)} → ${euros(line.toCents)}`;
  if (line.kind === "sold_out") return `${line.name} is crossed out (sold out)`;
  if (line.kind === "restocked") return `${line.name} is back on the board`;
  return `Add ${line.name} at ${euros(line.priceCents)}`;
}

export function BoardTab(ctx: OwnerCtx) {
  const { snapshot } = ctx;
  const [busy, setBusy] = useState(false);
  const [rules, setRules] = useState(DEFAULT_RULE_TEXT);
  const [diff, setDiff] = useState<DiffLine[] | null>(null);
  const [pendingItems, setPendingItems] = useState<BoardItem[] | null>(null);

  async function run(task: Parameters<OwnerCtx["run"]>[0]) {
    setBusy(true);
    try {
      return await ctx.run(task);
    } finally {
      setBusy(false);
    }
  }

  async function shrink(file: File): Promise<string> {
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

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xl">Taking orders</h2>
          <Button
            tone={ctx.paused ? "primary" : "quiet"}
            onClick={() => {
              const next = !ctx.paused;
              ctx.setPaused(next);
              ctx.toast(
                next
                  ? "Paused on this screen. Pausing for real customers isn't wired up yet, so orders can still come in."
                  : "Back to taking orders on this screen.",
                () => ctx.setPaused(!next),
              );
            }}
          >
            {ctx.paused ? "Start taking orders again" : "Pause orders"}
          </Button>
        </div>
        <Note>
          {ctx.paused
            ? "Paused here only — the pause button isn't connected behind the scenes yet, so this does not stop real orders."
            : "Pause is a preview for now: it changes this screen, but doesn't stop real orders yet."}
        </Note>
      </Card>

      <section aria-label="Board items" className="flex flex-col gap-3">
        <h2 className="text-xl">On the board</h2>
        {snapshot.products.length === 0 ? (
          <EmptyState title="The board is empty">
            Photograph your chalkboard below, or check the later-board example, to put items on
            sale.
          </EmptyState>
        ) : (
          snapshot.products.map((product) => (
            <BoardRow key={product.id} product={product} ctx={ctx} />
          ))
        )}
      </section>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Your rules</h2>
        <div className="flex flex-wrap gap-2">
          {snapshot.shop.rules.length === 0 ? (
            <Note>No rules saved yet.</Note>
          ) : (
            snapshot.shop.rules.map((rule) => <Chip key={rule.id}>{ruleLabel(rule)}</Chip>)
          )}
        </div>
        <div>
          <label htmlFor="rules-text" className="mb-1 block font-medium">
            Rules, in your own words
          </label>
          <textarea
            id="rules-text"
            value={rules}
            onChange={(event) => setRules(event.target.value)}
            rows={3}
            className="field"
            aria-describedby="rules-help"
          />
          <p id="rules-help" className="mt-1 text-sm text-muted">
            Example: 24 hours' notice for cakes, max 10 per order, no discounts.
          </p>
        </div>
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => void run(() => saveShopRules({ data: { text: rules } }))}
        >
          Save rules
        </Button>
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Photograph the board again</h2>
        <Note>
          We compare the photo with what's on sale now and show every change before anything is
          applied. Check prices and allergens yourself — we never guess those.
        </Note>
        <img
          src="/boards/opening.jpg"
          alt="Current sample chalkboard for Linden"
          className="w-full rounded-xl border border-line"
        />
        <div>
          <label htmlFor="board-photo" className="mb-1 block font-medium">
            Board photo
          </label>
          <input
            id="board-photo"
            type="file"
            accept="image/*"
            capture="environment"
            className="field"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              void (async () => {
                setBusy(true);
                try {
                  const dataUrl = await shrink(file);
                  const result = await readBoard({ data: { dataUrl } });
                  ctx.apply(result.snapshot);
                  setDiff(result.lines ?? []);
                  setPendingItems(result.items ?? null);
                  ctx.toast("Photo read. Check the changes below before applying.");
                } catch (err) {
                  ctx.toast(err instanceof Error ? err.message : "Could not read that photo.");
                } finally {
                  setBusy(false);
                }
              })();
            }}
          />
        </div>
        <img
          src="/boards/resync.jpg"
          alt="Later sample chalkboard: scone price up, soup crossed out"
          className="w-full rounded-xl border border-line"
        />
        <Button
          tone="quiet"
          disabled={busy}
          onClick={() => {
            setPendingItems(RESYNC_BOARD);
            setDiff(diffBoard(snapshot.products, RESYNC_BOARD));
            ctx.toast("Later board compared. Nothing is applied until you tap Apply.");
          }}
        >
          Compare the later chalkboard (example)
        </Button>
        {diff !== null ? (
          <div className="flex flex-col gap-2 rounded-xl border border-line bg-bg p-3">
            <h3 className="text-lg">What changed</h3>
            {diff.length === 0 ? (
              <p className="text-muted">No changes — the board already matches.</p>
            ) : (
              <ul className="list-disc pl-5">
                {diff.map((line) => (
                  <li key={`${line.kind}-${line.name}`}>{describe(line)}</li>
                ))}
              </ul>
            )}
            {pendingItems && diff.length > 0 ? (
              <Button
                disabled={busy}
                onClick={() =>
                  void (async () => {
                    const result = await run(() => commitBoard({ data: { items: pendingItems } }));
                    if (result?.ok) {
                      setDiff([]);
                      setPendingItems(null);
                    }
                  })()
                }
              >
                Apply these changes to the board
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function BoardRow({ product, ctx }: { product: ProductRow; ctx: OwnerCtx }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(product.name);
  const [price, setPrice] = useState((product.priceCents / 100).toFixed(2));
  const [lead, setLead] = useState(String(product.leadHours));
  const [stock, setStock] = useState(String(product.stock));
  const [formError, setFormError] = useState("");

  async function setAvailable(available: boolean, announce: boolean) {
    setBusy(true);
    const result = await ctx.run(() => saveProduct({ data: { id: product.id, available } }));
    setBusy(false);
    if (result?.ok && announce) {
      ctx.toast(
        available ? `${product.name} is back on the board.` : `${product.name} is sold out.`,
        () => void setAvailable(!available, false),
      );
    }
  }

  async function saveEdit() {
    const priceCents = Math.round(Number(price.replace(",", ".")) * 100);
    const leadHours = Number(lead);
    const stockCount = Number(stock);
    if (!name.trim()) return setFormError("Give the item a name.");
    if (!Number.isFinite(priceCents) || priceCents < 0)
      return setFormError("Enter a price like 3.50.");
    if (!Number.isInteger(leadHours) || leadHours < 0)
      return setFormError("Notice needed must be whole hours, 0 or more.");
    if (!Number.isInteger(stockCount) || stockCount < 0)
      return setFormError("Stock must be a whole number, 0 or more.");
    setFormError("");
    setBusy(true);
    const result = await ctx.run(() =>
      saveProduct({
        data: { id: product.id, name: name.trim(), priceCents, leadHours, stock: stockCount },
      }),
    );
    setBusy(false);
    if (result?.ok) setEditing(false);
  }

  const soldOut = !product.available;
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className={`text-lg font-semibold ${soldOut ? "text-muted line-through" : ""}`}>
            {product.name}
          </h3>
          <p className="text-muted">
            {euros(product.priceCents)}
            {product.detail ? ` · ${product.detail}` : ""}
            {product.leadHours > 0 ? ` · ${product.leadHours}h notice` : ""}
            {` · ${product.stock} in stock`}
          </p>
          <p className="text-sm text-muted">{allergensText(product)}</p>
          <p className="text-sm font-medium">{soldOut ? "Sold out" : "On sale"}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={!soldOut}
          aria-label={`${product.name} on sale`}
          disabled={busy}
          onClick={() => void setAvailable(soldOut, true)}
          className={`flex min-h-11 min-w-28 shrink-0 items-center justify-between gap-2 rounded-full border px-3 font-semibold disabled:opacity-50 ${
            soldOut ? "border-danger text-danger" : "border-ok text-ok"
          }`}
        >
          <span>{soldOut ? "Sold out" : "On sale"}</span>
          <span
            aria-hidden
            className={`h-5 w-9 rounded-full border ${soldOut ? "bg-bg" : "bg-ok/40"}`}
          >
            <span
              className={`block h-4 w-4 rounded-full bg-current transition-transform ${soldOut ? "" : "translate-x-4"}`}
            />
          </span>
        </button>
      </div>
      <div>
        <Button tone="quiet" aria-expanded={editing} onClick={() => setEditing((value) => !value)}>
          {editing ? "Close edit" : `Edit ${product.name}`}
        </Button>
      </div>
      {editing ? (
        <form
          className="flex flex-col gap-3 rounded-xl border border-line bg-bg p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void saveEdit();
          }}
        >
          <div>
            <label htmlFor={`name-${product.id}`} className="mb-1 block font-medium">
              Name
            </label>
            <input
              id={`name-${product.id}`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="field"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor={`price-${product.id}`} className="mb-1 block font-medium">
                Price (€)
              </label>
              <input
                id={`price-${product.id}`}
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                inputMode="decimal"
                className="field"
              />
            </div>
            <div>
              <label htmlFor={`lead-${product.id}`} className="mb-1 block font-medium">
                Notice (hours)
              </label>
              <input
                id={`lead-${product.id}`}
                value={lead}
                onChange={(e) => setLead(e.target.value)}
                inputMode="numeric"
                className="field"
              />
            </div>
            <div>
              <label htmlFor={`stock-${product.id}`} className="mb-1 block font-medium">
                Stock
              </label>
              <input
                id={`stock-${product.id}`}
                value={stock}
                onChange={(e) => setStock(e.target.value)}
                inputMode="numeric"
                className="field"
              />
            </div>
          </div>
          <p className="text-sm text-muted">
            Allergens can't be edited here yet — they only change when you check a new board photo,
            so they are never guessed.
          </p>
          {formError ? (
            <p role="alert" className="font-medium text-danger">
              {formError}
            </p>
          ) : null}
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save changes"}
          </Button>
        </form>
      ) : null}
    </Card>
  );
}
