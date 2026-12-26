import { useCallback, useEffect, useState } from "react";
import { connectPayPal, getShop } from "./awning.functions";
import type { ShopSnapshot } from "./shop.server";

const CREDS = "awning-sandbox";

export function useShop() {
  const [snapshot, setSnapshot] = useState<ShopSnapshot | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);

  const apply = useCallback((next: ShopSnapshot) => {
    setSnapshot(next);
    setError("");
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await getShop());
    } catch (err) {
      setError(err instanceof Error ? err.message : "The shop didn't load.");
    } finally {
      setPending(false);
    }
  }, [apply]);

  useEffect(() => {
    const raw = sessionStorage.getItem(CREDS);
    const boot = async () => {
      if (raw) {
        try {
          const creds = JSON.parse(raw) as { clientId?: string; secret?: string };
          if (creds.clientId && creds.secret) {
            const result = await connectPayPal({ data: { clientId: creds.clientId, secret: creds.secret } });
            apply(result.snapshot);
            if (!result.ok) sessionStorage.removeItem(CREDS);
            setPending(false);
            return;
          }
        } catch {
          sessionStorage.removeItem(CREDS);
        }
      }
      await refresh();
    };
    void boot();
  }, [apply, refresh]);

  return { snapshot, error, pending, apply, refresh };
}

export function rememberCreds(clientId: string, secret: string) {
  sessionStorage.setItem(CREDS, JSON.stringify({ clientId, secret }));
}

export function forgetCreds() {
  sessionStorage.removeItem(CREDS);
}

/**
 * Phase 0 owner gate: routes call server functions directly and cannot add
 * headers per call, so the browser presents the owner token as a cookie
 * (sent automatically on same-origin server-function requests; the server
 * also accepts x-awning-owner-token / Bearer for curl and agents).
 * JS-set, so not httpOnly — a stopgap until Better Auth sessions land.
 * No UI calls this yet; the owner can run it from the browser console or a
 * future settings field can. Demo mode needs no token at all.
 */
const OWNER_COOKIE = "awning_owner";

export function rememberOwnerToken(token: string) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${OWNER_COOKIE}=${encodeURIComponent(token.trim())}; Path=/; SameSite=Strict; Max-Age=${30 * 24 * 60 * 60}${secure}`;
}

export function forgetOwnerToken() {
  document.cookie = `${OWNER_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0`;
}
