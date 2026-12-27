import { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { Button, Card, Note } from "@/components/bits";
import { DataTable } from "@/components/tables";
import { askLedger, connectPayPal, disconnectPayPal, publishShop } from "@/lib/awning.functions";
import { forgetCreds, forgetOwnerToken, rememberOwnerToken } from "@/lib/use-shop";
import { plainStatus, plainSummary, whenText } from "./format";
import type { OwnerCtx } from "./types";

export function MoreTab(ctx: OwnerCtx) {
  const { snapshot } = ctx;
  const [busy, setBusy] = useState(false);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [ownerToken, setOwnerToken] = useState("");
  const [question, setQuestion] = useState("What did people ask for that I don't sell?");
  const [answer, setAnswer] = useState("");
  const [qr, setQr] = useState("");

  const endpoint = useMemo(() => {
    if (typeof window === "undefined") return `/shops/${snapshot.shop.slug}/mcp`;
    return `${window.location.origin}/shops/${snapshot.shop.slug}/mcp`;
  }, [snapshot.shop.slug]);

  useEffect(() => {
    void QRCode.toDataURL(endpoint, {
      margin: 1,
      width: 180,
      color: { dark: "#121410", light: "#f7f2e7" },
    })
      .then(setQr)
      .catch(() => setQr(""));
  }, [endpoint]);

  async function run(task: Parameters<OwnerCtx["run"]>[0]) {
    setBusy(true);
    try {
      return await ctx.run(task);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Open for orders</h2>
        <Note>
          {snapshot.shop.live
            ? "Your board is published — customers and their assistants can order from it."
            : "Your board isn't published yet. Publish it when the items and prices look right."}
        </Note>
        <Button
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void run(() => publishShop())}
        >
          {busy
            ? "Publishing…"
            : snapshot.shop.live
              ? "Publish the board again"
              : "Publish the board"}
        </Button>
        <div className="flex items-center gap-3">
          {qr ? (
            <img
              src={qr}
              alt="QR code customers' assistants use to reach this shop"
              width={180}
              height={180}
              className="h-28 w-28 rounded-lg bg-fg"
            />
          ) : null}
          <div className="min-w-0">
            <p className="font-medium">Shop link for assistants</p>
            <p className="break-all font-mono text-sm text-muted">{endpoint}</p>
            <Button
              tone="quiet"
              className="mt-2"
              onClick={() =>
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(endpoint);
                    ctx.toast("Shop link copied.");
                  } catch {
                    ctx.toast(
                      "Copy didn't work on this device — press and hold the link above to copy it.",
                    );
                  }
                })()
              }
            >
              Copy shop link
            </Button>
          </div>
        </div>
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Payments</h2>
        <Note>
          {snapshot.mode === "live"
            ? "Test payments are connected, so PayPal is handling checkout in test mode."
            : "No payment account is connected, so orders are demo-only and no real money moves."}{" "}
          Keys are sent to the server for this session only — they are not saved in this browser or
          written to the shop's records.
        </Note>
        <div>
          <label htmlFor="paypal-client-id" className="mb-1 block font-medium">
            PayPal test Client ID
          </label>
          <input
            id="paypal-client-id"
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="field font-mono"
          />
        </div>
        <div>
          <label htmlFor="paypal-secret" className="mb-1 block font-medium">
            PayPal test Secret
          </label>
          <input
            id="paypal-secret"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            type="password"
            autoComplete="new-password"
            className="field font-mono"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy || !clientId.trim() || !secret.trim()}
            aria-busy={busy || undefined}
            onClick={() =>
              void (async () => {
                const result = await run(() => connectPayPal({ data: { clientId, secret } }));
                if (result?.ok) setSecret("");
              })()
            }
          >
            {busy ? "Connecting…" : "Connect test payments"}
          </Button>
          <Button
            tone="quiet"
            disabled={busy || snapshot.mode !== "live"}
            aria-describedby={snapshot.mode !== "live" ? "disconnect-help" : undefined}
            onClick={() =>
              void (async () => {
                forgetCreds();
                await run(() => disconnectPayPal());
              })()
            }
          >
            Disconnect and use demo money
          </Button>
          {snapshot.mode !== "live" ? (
            <p id="disconnect-help" className="w-full text-sm text-muted">
              Already on demo money — nothing to disconnect.
            </p>
          ) : null}
        </div>
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Owner sign-in</h2>
        <Note>
          If this shop asks for an owner token, paste it here once on this device. In demo mode you
          don't need one.
        </Note>
        <div>
          <label htmlFor="owner-token" className="mb-1 block font-medium">
            Owner token
          </label>
          <input
            id="owner-token"
            value={ownerToken}
            onChange={(event) => setOwnerToken(event.target.value)}
            type="password"
            autoComplete="off"
            className="field font-mono"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            tone="quiet"
            disabled={!ownerToken.trim()}
            onClick={() => {
              rememberOwnerToken(ownerToken);
              setOwnerToken("");
              void ctx.refresh();
              ctx.toast("Owner token saved on this device and the board refreshed to check it.");
            }}
          >
            Save owner token
          </Button>
          <Button
            tone="quiet"
            onClick={() => {
              forgetOwnerToken();
              ctx.toast("Owner token removed from this device.");
            }}
          >
            Remove owner token
          </Button>
        </div>
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Ask about your shop</h2>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void (async () => {
              setBusy(true);
              try {
                const result = await askLedger({ data: { question } });
                ctx.apply(result.snapshot);
                setAnswer(plainSummary(result.answer ?? result.summary));
              } catch (err) {
                setAnswer(
                  err instanceof Error
                    ? plainSummary(err.message)
                    : "That question didn't go through.",
                );
              } finally {
                setBusy(false);
              }
            })();
          }}
        >
          <div>
            <label htmlFor="shop-question" className="mb-1 block font-medium">
              Your question
            </label>
            <input
              id="shop-question"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              className="field"
            />
          </div>
          <Button
            type="submit"
            tone="quiet"
            disabled={busy || !question.trim()}
            aria-busy={busy || undefined}
          >
            {busy ? "Asking…" : "Ask"}
          </Button>
          {answer ? (
            <p role="status" aria-live="polite" className="leading-relaxed">
              {answer}
            </p>
          ) : null}
        </form>
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Who's been asking</h2>
        <DataTable
          caption="Assistants that asked this shop"
          columns={["Assistant", "Asks", "Stopped by rules", "Paid"]}
          empty="No assistants have asked yet."
          rows={snapshot.agents.map((agent) => [
            agent.agentName,
            agent.asks,
            agent.blocked,
            agent.captured,
          ])}
        />
      </Card>

      <Card className="flex flex-col gap-3">
        <h2 className="text-xl">Orders your rules stopped</h2>
        <DataTable
          caption="Orders stopped by your rules"
          columns={["Why it stopped", "Customer note", "When"]}
          empty="Nothing has been stopped by your rules."
          rows={snapshot.blocked.map((row) => [
            plainSummary(row.reason),
            row.notes || "—",
            whenText(row.createdAt),
          ])}
        />
        <Note>
          Stopped orders are listed for your records ({plainStatus("blocked").toLowerCase()}).
          Nothing was charged for them.
        </Note>
      </Card>

      <Card className="flex flex-col gap-2">
        <h2 className="text-xl">Help</h2>
        <Note>
          Today is your decision inbox. Board is what's on sale. Asked for is what people wanted but
          couldn't buy. Prices and allergens are always yours to set — Awning never invents them.
        </Note>
      </Card>
    </div>
  );
}
