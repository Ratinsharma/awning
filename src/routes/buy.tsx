import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  Feedback,
  Loading,
  Mode,
  Note,
  OpenPill,
} from "@/components/bits";
import {
  EU_ALLERGENS,
  allergenLabel,
  allergensText,
  freshnessText,
  plainStatus,
  plainSummary,
} from "@/components/owner/format";
import { Shell } from "@/components/shell";
import { askShop, capturePayment, placeOrder } from "@/lib/awning.functions";
import { SAMPLE_ASK } from "@/lib/boards";
import { euros } from "@/lib/money";
import { useShop } from "@/lib/use-shop";
import type { QuoteBody } from "@/lib/shop.server";

export const Route = createFileRoute("/buy")({
  component: BuyerPage,
  head: () => ({ meta: [{ title: "See the board — Awning" }] }),
});

type Placed = { orderId: string; totalCents: number; lines: string; status: string };

function BuyerPage() {
  const { snapshot, pending, error, apply, refresh, loadedAt } = useShop();
  const [query, setQuery] = useState(SAMPLE_ASK);
  const [quote, setQuote] = useState<QuoteBody | null>(null);
  const [note, setNote] = useState("");
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [approveUrl, setApproveUrl] = useState<string | null>(null);
  const [busyKind, setBusyKind] = useState<"" | "ask" | "place" | "capture">("");
  const busy = busyKind !== "";
  const [useAlt, setUseAlt] = useState(false);
  const [avoid, setAvoid] = useState<string[]>([]);
  const [notifyConsent, setNotifyConsent] = useState(false);
  const [notifyContact, setNotifyContact] = useState("");
  const [notifySaved, setNotifySaved] = useState(false);

  const boardAllergens = useMemo(() => {
    const present = new Set(snapshot?.products.flatMap((product) => product.allergens) ?? []);
    return EU_ALLERGENS.filter((allergen) => present.has(allergen));
  }, [snapshot]);

  async function ask(alternatives: boolean) {
    setBusyKind("ask");
    setUseAlt(alternatives);
    try {
      const result = await askShop({
        data: { query, agentName: "buyer", useAlternatives: alternatives },
      });
      apply(result.snapshot);
      setQuote(result.quote ?? null);
      setNote(plainSummary(result.summary));
    } catch (err) {
      setNote(
        err instanceof Error
          ? plainSummary(err.message)
          : "The shop didn't answer. Try again in a moment.",
      );
    } finally {
      setBusyKind("");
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
          <Loading label="Opening the board…" heading="See the board" />
        )}
      </Shell>
    );
  }

  const visible = snapshot.products.filter(
    (product) => !product.allergens.some((allergen) => avoid.includes(allergen)),
  );
  const hiddenCount = snapshot.products.length - visible.length;
  const hasAlternative = quote?.issues.some((issue) =>
    issue.resolutionOptions.some((option) => option.action === "SUGGEST_ALTERNATIVE"),
  );
  const order = placed ? snapshot.orders.find((row) => row.id === placed.orderId) : undefined;
  const passStatus = order ? plainStatus(order.status) : placed?.status;
  const paymentDone = order ? ["captured", "tracked", "refunded"].includes(order.status) : false;

  return (
    <Shell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl">{snapshot.shop.name}</h1>
          <p className="text-muted">
            {freshnessText(loadedAt, Date.now())} ·{" "}
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={pending}
              aria-busy={pending || undefined}
              className="min-h-11 rounded-lg px-1 font-medium text-primary underline disabled:opacity-60"
            >
              {pending ? "Refreshing…" : "Refresh"}
            </button>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <OpenPill open={snapshot.shop.live} />
          <Mode mode={snapshot.mode} />
        </div>
      </div>
      <Note>
        This is the board a person sees. An assistant asking for you gets the same items, prices and
        allergens — no separate menu.
      </Note>
      {error ? (
        <ErrorState
          title="Couldn't refresh — showing the last checked board"
          message={plainSummary(error)}
          onRetry={() => void refresh()}
          retrying={pending}
        />
      ) : null}
      <Feedback message={note} />

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">On the board today</h2>
        {boardAllergens.length > 0 ? (
          <fieldset>
            <legend className="mb-1 font-medium">Hide anything containing…</legend>
            <div className="flex flex-wrap gap-1">
              {boardAllergens.map((allergen) => (
                <label
                  key={allergen}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-line px-3 hover:bg-surface-2"
                >
                  <input
                    type="checkbox"
                    checked={avoid.includes(allergen)}
                    onChange={(event) =>
                      setAvoid((prev) =>
                        event.target.checked
                          ? [...prev, allergen]
                          : prev.filter((item) => item !== allergen),
                      )
                    }
                    className="h-5 w-5"
                  />
                  {allergenLabel(allergen)}
                </label>
              ))}
            </div>
            {hiddenCount > 0 ? (
              <p className="mt-1 text-sm text-muted" role="status">
                Hiding {hiddenCount} {hiddenCount === 1 ? "item" : "items"}. Allergens are as listed
                by the shop — always tell the counter about an allergy too.
              </p>
            ) : null}
          </fieldset>
        ) : null}
        {visible.length === 0 ? (
          snapshot.products.length === 0 ? (
            <EmptyState title="The board is empty right now">
              Nothing is on sale yet. Ask below and the shop will see what you wanted.
            </EmptyState>
          ) : (
            <EmptyState title="Nothing matches that filter">
              Try unticking an allergen, or ask below — the shop may be able to help another way.
            </EmptyState>
          )
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {visible.map((product) => (
              <li
                key={product.id}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
              >
                <div className="min-w-0">
                  <p
                    className={`font-semibold ${product.available ? "" : "text-muted line-through"}`}
                  >
                    {product.name}
                    {product.available ? "" : " — sold out"}
                  </p>
                  <p className="text-sm text-muted">
                    {product.detail ? `${product.detail} · ` : ""}
                    {allergensText(product)}
                    {product.leadHours > 0 ? ` · needs ${product.leadHours}h notice` : ""}
                  </p>
                </div>
                <p className="font-semibold">{euros(product.priceCents)}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Ask for something</h2>
        <div>
          <label htmlFor="buyer-ask" className="mb-1 block font-medium">
            What would you like?
          </label>
          <textarea
            id="buyer-ask"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              // The quote/total below belong to the previous wording; clear
              // them so an order can never be placed at a stale total.
              setQuote(null);
              setUseAlt(false);
            }}
            rows={3}
            className="field"
            aria-describedby="buyer-ask-help"
          />
          <p id="buyer-ask-help" className="mt-1 text-sm text-muted">
            Say any allergy and a spending limit in your own words, for example “nut-free, under
            €20”.
          </p>
        </div>
        <Button
          disabled={busy || !query.trim()}
          aria-busy={busyKind === "ask" || undefined}
          onClick={() => void ask(false)}
        >
          {busyKind === "ask" ? "Asking…" : `Ask ${snapshot.shop.name}`}
        </Button>

        {quote?.intent ? (
          <p className="text-muted" role="status">
            We heard: {quote.intent.nutFree ? "nut-free" : "no nut restriction"}
            {quote.intent.maxCents != null
              ? `, spending limit ${euros(quote.intent.maxCents)}`
              : ", no spending limit"}
            .
          </p>
        ) : null}

        {quote?.issues.map((issue, issueIndex) => (
          <div
            key={`${issue.code}-${issueIndex}`}
            className="flex flex-col gap-2 rounded-xl border border-line bg-bg p-3"
          >
            <p className="font-medium">{plainSummary(issue.userMessage)}</p>
            {issue.resolutionOptions.length > 0 ? (
              <div className="flex flex-col gap-2" role="group" aria-label="Your choices">
                {issue.resolutionOptions.map((option) => (
                  <ResolutionCard
                    key={option.action}
                    action={option.action}
                    label={option.label}
                    busy={busy}
                    onAlternative={() => void ask(true)}
                  />
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted">
                No swap to offer for this one — try asking a different way.
              </p>
            )}
          </div>
        ))}

        {quote && quote.status === "INCOMPLETE" ? (
          <div className="flex flex-col gap-2 rounded-xl border border-line bg-bg p-3">
            <h3 className="text-lg">Tell you if they add it?</h3>
            <p className="text-sm text-muted">
              Your ask is counted for the owner. With consent we store a hashed
              contact for one message if this appears; sending needs the shop's
              messaging credentials, so no message is promised yet.
            </p>
            <label className="flex min-h-11 items-start gap-2">
              <input
                type="checkbox"
                checked={notifyConsent}
                onChange={(event) => {
                  setNotifyConsent(event.target.checked);
                  setNotifySaved(false);
                }}
                className="mt-1 h-5 w-5 shrink-0"
              />
              <span>
                Yes — contact me once if this appears on the board. No other messages, and I can
                stop it any time.
              </span>
            </label>
            {notifyConsent ? (
              <>
                <div>
                  <label htmlFor="notify-contact" className="mb-1 block font-medium">
                    Phone or email
                  </label>
                  <input
                    id="notify-contact"
                    value={notifyContact}
                    onChange={(event) => setNotifyContact(event.target.value)}
                    autoComplete="email"
                    className="field"
                  />
                </div>
                <Button
                  tone="quiet"
                  disabled={!notifyContact.trim() || busy}
                  onClick={() =>
                    void (async () => {
                      const result = await askShop({
                        data: {
                          query,
                          agentName: "buyer-web",
                          notifyContact: notifyContact.trim(),
                          notifyConsent: true,
                        },
                      });
                      if (result.waitlist?.waitlisted) setNotifySaved(true);
                    })()
                  }
                >
                  Save my one-message consent
                </Button>
                {notifySaved ? (
                  <p role="status" aria-live="polite" className="text-muted">
                    Saved. One message if this appears on the board, once the shop's
                    messaging is connected. You can stop it any time.
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        {quote?.cart ? (
          <div className="flex flex-col gap-2 rounded-xl border border-primary/60 bg-bg p-3">
            <h3 className="text-lg">Your order</h3>
            <ul>
              {quote.cart.lines.map((line) => (
                <li key={line.sku} className="flex justify-between gap-3 py-1">
                  <span>
                    {line.qty} × {line.name}
                  </span>
                  <span>{euros(line.qty * line.unitCents)}</span>
                </li>
              ))}
            </ul>
            <p className="flex justify-between border-t border-line pt-2 font-semibold">
              <span>Total</span>
              <span>{euros(quote.cart.totalCents)}</span>
            </p>
            <Button
              disabled={busy}
              aria-busy={busyKind === "place" || undefined}
              onClick={() =>
                void (async () => {
                  setBusyKind("place");
                  try {
                    const result = await placeOrder({
                      data: { query, agentName: "buyer", useAlternatives: useAlt },
                    });
                    apply(result.snapshot);
                    setNote(plainSummary(result.summary));
                    setApproveUrl(result.approveUrl ?? null);
                    setQuote(result.quote ?? quote);
                    if (result.orderId) {
                      setPlaced({
                        orderId: result.orderId,
                        totalCents: quote.cart?.totalCents ?? 0,
                        lines:
                          quote.cart?.lines
                            .map((line) => `${line.qty} × ${line.name}`)
                            .join(", ") ?? "",
                        status: "Waiting for payment",
                      });
                    }
                  } catch (err) {
                    setNote(
                      err instanceof Error
                        ? plainSummary(err.message)
                        : "The order didn't go through.",
                    );
                  } finally {
                    setBusyKind("");
                  }
                })()
              }
            >
              {busyKind === "place"
                ? "Placing order…"
                : `Place order — ${euros(quote.cart.totalCents)}`}
            </Button>
            {hasAlternative ? (
              <Note>The swap you accepted is included above. Check it before ordering.</Note>
            ) : null}
          </div>
        ) : null}

        {approveUrl && !paymentDone ? (
          <a
            href={approveUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center font-semibold text-primary underline"
          >
            Approve the payment in PayPal (test account)
          </a>
        ) : null}
      </Card>

      {placed ? (
        <Card className="flex flex-col items-center gap-2 border-primary/60 text-center">
          <p className="text-sm font-semibold uppercase tracking-wide text-primary">Pickup pass</p>
          <p
            className="font-mono text-3xl font-bold tracking-widest"
            aria-label={`Pickup code ${placed.orderId.slice(-6).toUpperCase().split("").join(" ")}`}
          >
            {placed.orderId.slice(-6).toUpperCase()}
          </p>
          <p className="font-semibold">{placed.lines}</p>
          <p>
            {euros(placed.totalCents)} · {passStatus}
          </p>
          <Note>
            Show this code at the counter. Keep this screen — it is your proof of the order.
          </Note>
          <Button
            tone="quiet"
            disabled={busy || paymentDone}
            aria-busy={busyKind === "capture" || undefined}
            onClick={() =>
              void (async () => {
                setBusyKind("capture");
                try {
                  const result = await capturePayment({ data: { orderId: placed.orderId } });
                  apply(result.snapshot);
                  setNote(plainSummary(result.summary));
                  setApproveUrl(result.approveUrl ?? approveUrl);
                } catch (err) {
                  setNote(
                    err instanceof Error ? plainSummary(err.message) : "Payment didn't confirm.",
                  );
                } finally {
                  setBusyKind("");
                }
              })()
            }
          >
            {paymentDone
              ? "Payment confirmed ✓"
              : busyKind === "capture"
                ? "Confirming payment…"
                : "Confirm payment"}
          </Button>
        </Card>
      ) : null}
    </Shell>
  );
}

function ResolutionCard({
  action,
  label,
  busy,
  onAlternative,
}: {
  action: string;
  label: string;
  busy: boolean;
  onAlternative: () => void;
}) {
  const friendly: Record<string, { title: string; body: string }> = {
    SUGGEST_ALTERNATIVE: {
      title: "Take the swap we suggest",
      body: "We'll ask again with the closest alternative. Nothing is swapped silently — you see the new order first.",
    },
    REMOVE_ITEM: {
      title: "Leave that item out",
      body: "Edit your ask above without it, then ask again.",
    },
    MODIFY_CART: {
      title: "Change the order",
      body: "Your ask goes past a shop rule (quantity, notice, or limit). Edit it above, then ask again.",
    },
    WAIT_FOR_RESTOCK: {
      title: "Wait until it's back",
      body: "It's sold out or needs more notice. Tick “tell you if they add it” below, or ask again later.",
    },
  };
  const copy = friendly[action] ?? {
    title: label || "Another way",
    body: "Edit your ask above, then ask again.",
  };
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="font-semibold">{copy.title}</p>
      <p className="text-sm text-muted">{copy.body}</p>
      {action === "SUGGEST_ALTERNATIVE" ? (
        <Button tone="quiet" className="mt-2" disabled={busy} onClick={onAlternative}>
          Yes, ask with the swap
        </Button>
      ) : (
        <Button
          tone="quiet"
          className="mt-2"
          disabled={busy}
          onClick={() => {
            const field = document.getElementById("buyer-ask");
            field?.scrollIntoView({ block: "center" });
            field?.focus();
          }}
        >
          Edit my ask
        </Button>
      )}
    </div>
  );
}
