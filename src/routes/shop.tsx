import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ErrorState,
  Feedback,
  Loading,
  Mode,
  OpenPill,
  ToastBar,
  type Toast,
} from "@/components/bits";
import { BoardTab } from "@/components/owner/board";
import { freshnessText, plainSummary } from "@/components/owner/format";
import { GapsTab } from "@/components/owner/gaps";
import { MoreTab } from "@/components/owner/more";
import { TodayTab } from "@/components/owner/today";
import type { OwnerCtx } from "@/components/owner/types";
import { Shell } from "@/components/shell";
import { useShop } from "@/lib/use-shop";
import type { Action } from "@/lib/shop.server";

export const Route = createFileRoute("/shop")({ component: ShopPage });

type Tab = "today" | "board" | "asked" | "more";
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: "today", label: "Today", icon: "☀" },
  { id: "board", label: "Board", icon: "▦" },
  { id: "asked", label: "Asked for", icon: "?" },
  { id: "more", label: "More", icon: "…" },
];

function ShopPage() {
  const { snapshot, error, pending, apply, refresh, loadedAt } = useShop();
  const [tab, setTab] = useState<Tab>("today");
  const [note, setNote] = useState("");
  const [paused, setPaused] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const showToast = useCallback((message: string, onUndo?: () => void) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message, onUndo, undoLabel: "Undo" });
    toastTimer.current = setTimeout(() => setToast(null), 10_000);
  }, []);

  const run = useCallback(
    async (task: () => Promise<Action>): Promise<Action | null> => {
      try {
        const result = await task();
        apply(result.snapshot);
        setNote(plainSummary(result.summary));
        return result;
      } catch (err) {
        setNote(
          plainSummary(
            err instanceof Error
              ? err.message
              : "That step didn't go through. Nothing was changed — try again.",
          ),
        );
        return null;
      }
    },
    [apply],
  );

  if (!snapshot) {
    return (
      <Shell>
        {error && !pending ? (
          <ErrorState message={plainSummary(error)} onRetry={() => void refresh()} />
        ) : (
          <Loading label="Opening your shop…" />
        )}
      </Shell>
    );
  }

  const needsOk = snapshot.orders.filter((order) =>
    ["owner_review", "refund_proposed", "refund_pending", "needs_attention"].includes(order.status),
  ).length;
  const openGaps = snapshot.gaps.filter((gap) => gap.status === "open").length;
  const badge = (id: Tab) => (id === "today" ? needsOk : id === "asked" ? openGaps : 0);

  const ctx: OwnerCtx = { snapshot, apply, run, toast: showToast, paused, setPaused };

  return (
    <Shell wideBottomNav>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl">{snapshot.shop.name}</h1>
          <p className="text-muted">
            {freshnessText(loadedAt, now)} ·{" "}
            <button
              type="button"
              onClick={() => void refresh()}
              className="min-h-11 font-medium text-primary underline"
            >
              Refresh
            </button>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <OpenPill open={snapshot.shop.live} paused={paused} />
          <Mode mode={snapshot.mode} />
        </div>
      </div>

      {error ? <ErrorState message={plainSummary(error)} onRetry={() => void refresh()} /> : null}
      <Feedback message={note} />

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "today" ? <TodayTab {...ctx} /> : null}
        {tab === "board" ? <BoardTab {...ctx} /> : null}
        {tab === "asked" ? <GapsTab {...ctx} /> : null}
        {tab === "more" ? <MoreTab {...ctx} /> : null}
      </div>

      <nav
        aria-label="Shop"
        className="bottom-nav fixed inset-x-0 bottom-0 z-20 border-t border-line bg-bg/97 backdrop-blur"
      >
        <div
          role="tablist"
          aria-label="Shop sections"
          className="mx-auto grid max-w-3xl grid-cols-4"
        >
          {TABS.map(({ id, label, icon }) => {
            const selected = tab === id;
            const count = badge(id);
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`tab-${id}`}
                aria-selected={selected}
                aria-controls={`panel-${id}`}
                onClick={() => setTab(id)}
                className={`relative flex min-h-16 flex-col items-center justify-center gap-0.5 px-1 py-2 text-sm ${
                  selected ? "font-bold text-primary" : "text-muted"
                }`}
              >
                <span aria-hidden className="text-lg leading-none">
                  {icon}
                </span>
                <span>
                  {label}
                  {count > 0 ? <span className="sr-only">, {count} waiting</span> : null}
                </span>
                {count > 0 ? (
                  <span
                    aria-hidden
                    className="absolute right-[calc(50%-1.6rem)] top-1.5 min-w-6 rounded-full bg-primary px-1.5 py-0.5 text-xs font-bold text-bg"
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </nav>

      <ToastBar toast={toast} onDismiss={() => setToast(null)} />
    </Shell>
  );
}
