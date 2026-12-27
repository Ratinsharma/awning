import { getSql, type Sql } from "@/lib/db";
import { ensureShop, loadSnapshot } from "@/infra/db/shop-repo";
import { auditShopEvent } from "./audit";
import {
  OPEN_PAUSE_STATE,
  pauseDecision,
  pauseStateFromEvents,
  type PauseEvent,
  type ShopPauseState,
} from "./owner-core";
import { resolveShopSlug, type Action } from "./types";
import { log } from "./log";

/**
 * Real shop pause (Phase 5 Team C): duration/reason/auto-resume with a
 * buyer-visible state. Replaces the local-only preview toggle in
 * components/owner/board.tsx.
 *
 * Storage: shops has no pause columns and migrations are owned elsewhere,
 * so pause/resume are append-only agent_events (kind shop_paused /
 * shop_resumed, JSON detail) and current state is derived from the latest
 * event (owner-core pauseStateFromEvents). Auto-resume is lazy and exact:
 * at/after resumesAt every read reports open, no cron needed. Pausing an
 * already-paused shop replaces the pause (latest event wins); concurrent
 * pauses resolve the same way. When a migration adds shops.paused_until /
 * pause_reason, only this module changes — the exported API stays.
 *
 * Pause stops NEW ordering only. It never blocks capture of an approved
 * order, pickup tracking, or refunds (docs/runbooks/incident-money.md:
 * "Never pause refunds").
 *
 * Wiring (coordinator):
 * 1. Owner-gated server fns pauseShopOrders / resumeShopOrders calling
 *    pauseShop / resumeShop; board.tsx toggle calls them and renders
 *    Action.pause instead of local state.
 * 2. Buyer-visible state: include getShopPause() in the snapshot
 *    (ShopSnapshot.shop.pause is typed; loadSnapshot in shop-repo.ts or
 *    getShop in awning.functions.ts can attach it — it must survive
 *    redactSnapshot for anonymous buyers, it contains no owner data) and
 *    in menuForAgent (studio.ts) so MCP buyers see it too.
 * 3. Enforcement: placeShop (orders-place.ts) and quoteShop/resolve
 *    (resolve.ts) must call assertAcceptingOrders(shop) first and return
 *    its summary/buyerMessage without creating an order or signed cart.
 *    Until that wiring lands, pause is recorded and readable but does
 *    not yet stop orders — do not label it live in the UI before then.
 */

export type PauseShopInput = {
  /** Pause length in minutes (5..10080). Exactly one of this / until. */
  durationMinutes?: number;
  /** Auto-resume time (ISO). Exactly one of this / durationMinutes. */
  until?: string;
  /** Buyer-visible reason, e.g. "oven down". Optional, max 140 chars. */
  reason?: string;
  shopSlug?: string;
  now?: Date;
};

async function latestPauseEvents(sql: Sql, shop: string): Promise<PauseEvent[]> {
  return sql<{ kind: string; detail: string; created_at: string }>`
    select kind, detail,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at
    from agent_events
    where shop_id = ${shop} and kind in ('shop_paused', 'shop_resumed')
    order by id desc limit 5`.then((rows) =>
    rows.map((row) => ({ kind: row.kind, detail: row.detail, createdAt: row.created_at })),
  );
}

/** Current buyer-visible pause state. Read-only; auto-resume applies here. */
export async function getShopPause(
  shopSlug?: string,
  now: Date = new Date(),
): Promise<ShopPauseState> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  await ensureShop(sql, shop);
  return pauseStateFromEvents(await latestPauseEvents(sql, shop), now);
}

/**
 * Guard for ordering paths: ok when open, otherwise the buyer-facing
 * refusal. Coordinator wiring: call at the top of placeShop/quoteShop.
 */
export async function assertAcceptingOrders(
  shopSlug?: string,
  now: Date = new Date(),
): Promise<{ ok: boolean; summary: string; pause: ShopPauseState }> {
  const pause = await getShopPause(shopSlug, now);
  return pause.paused
    ? { ok: false, summary: pause.buyerMessage, pause }
    : { ok: true, summary: "Ordering is open.", pause };
}

export async function pauseShop(input: PauseShopInput): Promise<Action> {
  const shop = resolveShopSlug(input.shopSlug);
  const now = input.now ?? new Date();
  const decision = pauseDecision({ ...input, now });
  if (!decision.ok) {
    return {
      ok: false,
      summary: decision.summary,
      snapshot: await loadSnapshot(shop),
      pause: await getShopPause(shop, now),
    };
  }
  const sql = await getSql();
  await ensureShop(sql, shop);
  const previous = pauseStateFromEvents(await latestPauseEvents(sql, shop), now);
  await auditShopEvent(sql, shop, "shop_paused", {
    reason: decision.reason,
    pausedAt: decision.pausedAt,
    resumesAt: decision.resumesAt,
    durationMinutes: decision.durationMinutes,
    replacedPauseUntil: previous.paused ? previous.resumesAt : null,
  });
  const pause = await getShopPause(shop, now);
  log("info", "shop.paused", { shop, durationMinutes: decision.durationMinutes });
  return {
    ok: true,
    summary: previous.paused
      ? `Pause updated. ${pause.buyerMessage}`
      : `Ordering paused. ${pause.buyerMessage} Existing orders, pickups and refunds are unaffected.`,
    snapshot: await loadSnapshot(shop),
    pause,
  };
}

export async function resumeShop(shopSlug?: string, now: Date = new Date()): Promise<Action> {
  const shop = resolveShopSlug(shopSlug);
  const sql = await getSql();
  await ensureShop(sql, shop);
  const current = pauseStateFromEvents(await latestPauseEvents(sql, shop), now);
  if (!current.paused) {
    return {
      ok: true,
      summary: "Ordering is already open.",
      snapshot: await loadSnapshot(shop),
      pause: { ...OPEN_PAUSE_STATE },
    };
  }
  await auditShopEvent(sql, shop, "shop_resumed", {
    resumedAt: now.toISOString(),
    wasPausedUntil: current.resumesAt,
    reason: current.reason,
  });
  log("info", "shop.resumed", { shop });
  return {
    ok: true,
    summary: "Ordering is open again.",
    snapshot: await loadSnapshot(shop),
    pause: { ...OPEN_PAUSE_STATE },
  };
}
