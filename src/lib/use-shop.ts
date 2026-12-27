import { useCallback, useEffect, useRef, useState } from "react";
import { getShop } from "./awning.functions";
import type { ShopSnapshot } from "./shop.server";

const LEGACY_CREDS = "awning-sandbox";

export function useShop() {
  const [snapshot, setSnapshot] = useState<ShopSnapshot | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  // Sequence guard: only the newest load may land. A slow refresh started
  // before an action must not overwrite that action's fresher snapshot.
  const seq = useRef(0);

  const apply = useCallback((next: ShopSnapshot) => {
    seq.current += 1;
    setSnapshot(next);
    setError("");
    setLoadedAt(Date.now());
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    setPending(true);
    try {
      const next = await getShop();
      if (seq.current !== mine) return;
      setSnapshot(next);
      setError("");
      setLoadedAt(Date.now());
    } catch (err) {
      if (seq.current !== mine) return;
      setError(err instanceof Error ? err.message : "The shop didn't load.");
    } finally {
      if (seq.current === mine) setPending(false);
    }
  }, []);

  useEffect(() => {
    // Payment secrets are no longer kept in browser storage (plan §3):
    // clear any legacy copy instead of silently reconnecting with it.
    try {
      sessionStorage.removeItem(LEGACY_CREDS);
    } catch {
      /* storage unavailable */
    }
    void refresh();
  }, [refresh]);

  return { snapshot, error, pending, apply, refresh, loadedAt };
}

/** Kept for callers that clear legacy storage; secrets are never stored now. */
export function forgetCreds() {
  try {
    sessionStorage.removeItem(LEGACY_CREDS);
  } catch {
    /* storage unavailable */
  }
}

/**
 * Phase 0 owner gate: routes call server functions directly and cannot add
 * headers per call, so the browser presents the owner token as a cookie
 * (sent automatically on same-origin server-function requests; the server
 * also accepts x-awning-owner-token / Bearer for curl and agents).
 * JS-set, so not httpOnly — a stopgap until Better Auth sessions land.
 * Demo mode needs no token at all.
 */
const OWNER_COOKIE = "awning_owner";

export function rememberOwnerToken(token: string) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${OWNER_COOKIE}=${encodeURIComponent(token.trim())}; Path=/; SameSite=Strict; Max-Age=${30 * 24 * 60 * 60}${secure}`;
}

export function forgetOwnerToken() {
  document.cookie = `${OWNER_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0`;
}
