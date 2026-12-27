import type { ButtonHTMLAttributes, ReactNode } from "react";
import { euros } from "@/lib/money";

export function Button({
  tone = "primary",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "primary" | "quiet" | "danger" }) {
  const look =
    tone === "primary"
      ? "bg-primary font-semibold text-bg hover:opacity-90 active:opacity-80"
      : tone === "danger"
        ? "border border-danger bg-transparent font-semibold text-danger hover:bg-surface"
        : "border border-line bg-transparent text-fg hover:bg-surface";
  return (
    <button
      type={type}
      {...props}
      className={`inline-flex min-h-11 items-center justify-center rounded-lg px-4 py-2 text-center text-base transition-opacity disabled:cursor-not-allowed disabled:opacity-50 ${look} ${className}`}
    />
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-2xl border border-line bg-surface p-4 ${className}`}>
      {children}
    </section>
  );
}

/** Plain words for the money mode: never jargon on an owner or buyer screen. */
export function Mode({ mode }: { mode: "live" | "replay" }) {
  return (
    <span
      className={`inline-flex min-h-8 items-center rounded-full border px-3 py-1 text-sm font-medium ${
        mode === "live" ? "border-primary text-primary" : "border-line text-muted"
      }`}
    >
      {mode === "live" ? "Taking real payments" : "Demo — no real money"}
    </span>
  );
}

export function OpenPill({ open, paused }: { open: boolean; paused?: boolean }) {
  const label = paused ? "Paused" : open ? "Open" : "Not open yet";
  return (
    <span
      className={`inline-flex min-h-8 items-center gap-2 rounded-full border px-3 py-1 text-sm font-semibold ${
        paused || !open ? "border-danger text-danger" : "border-ok text-ok"
      }`}
    >
      <span aria-hidden>{paused || !open ? "■" : "●"}</span>
      {label}
    </span>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="text-base leading-relaxed text-muted">{children}</p>;
}

export function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex min-h-8 items-center rounded-full border border-line px-3 py-1 text-sm text-fg">
      {children}
    </span>
  );
}

export function Skeleton({ className = "h-24" }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden />;
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex flex-col gap-3" role="status" aria-live="polite">
      <Skeleton className="h-8 w-40" />
      <Skeleton className="h-48" />
      <Skeleton className="h-16" />
      <p className="text-muted">{label}</p>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Card className="flex flex-col items-start gap-2">
      <h2 className="text-xl">{title}</h2>
      {children ? <Note>{children}</Note> : null}
      {action}
    </Card>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Card className="flex flex-col items-start gap-3 border-danger/60">
      <h2 className="text-xl">That didn't load</h2>
      <p role="alert" className="leading-relaxed">
        {message} Nothing was changed. Check your connection, then try again.
      </p>
      {onRetry ? <Button onClick={onRetry}>Try again</Button> : null}
    </Card>
  );
}

export function Feedback({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p
      role="status"
      aria-live="polite"
      className="rounded-xl border border-line bg-surface px-4 py-3 leading-relaxed"
    >
      {message}
    </p>
  );
}

export type Toast = { id: number; message: string; undoLabel?: string; onUndo?: () => void };

export function ToastBar({ toast, onDismiss }: { toast: Toast | null; onDismiss: () => void }) {
  if (!toast) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="toast-in fixed inset-x-4 bottom-24 z-30 mx-auto flex max-w-xl items-center gap-2 rounded-xl border border-primary/60 bg-surface-2 px-4 py-2 shadow-lg sm:bottom-6"
    >
      <p className="min-w-0 flex-1 leading-snug">{toast.message}</p>
      {toast.onUndo ? (
        <button
          type="button"
          onClick={() => {
            toast.onUndo?.();
            onDismiss();
          }}
          className="min-h-11 shrink-0 rounded-lg px-3 font-semibold text-primary underline"
        >
          {toast.undoLabel ?? "Undo"}
        </button>
      ) : null}
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss message"
        className="min-h-11 min-w-11 shrink-0 rounded-lg text-muted"
      >
        ✕
      </button>
    </div>
  );
}

export const APPROVAL_STEPS = [
  "Customer asks",
  "Your rules check it",
  "You decide",
  "Payment confirmed",
] as const;

/**
 * Approval card v2: café-words headline, who / amount / why / consequence,
 * amount in the approve label, a decline path, expiry only when data exists.
 * `declineNote` is shown honestly when declining is not wired to a backend.
 */
export function ApprovalCard({
  headline,
  who,
  amountCents,
  why,
  consequence,
  customerNote,
  expiryNote,
  busy,
  approveLabel,
  onApprove,
  onDecline,
  onEdit,
  declineNote,
}: {
  headline: string;
  who: string;
  amountCents?: number;
  why: string;
  consequence: string;
  customerNote?: string;
  expiryNote?: string;
  busy: boolean;
  approveLabel?: string;
  onApprove: () => void;
  onDecline?: () => void;
  onEdit?: () => void;
  declineNote?: string;
}) {
  return (
    <Card className="flex flex-col gap-3 border-primary/60">
      <p className="text-sm font-semibold uppercase tracking-wide text-primary">Needs your OK</p>
      <h2 className="text-2xl leading-tight">{headline}</h2>
      <dl className="flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-semibold">Who:</dt>
          <dd>{who}</dd>
        </div>
        {amountCents != null ? (
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-semibold">Amount:</dt>
            <dd>{euros(amountCents)}</dd>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-semibold">Why you're being asked:</dt>
          <dd>{why}</dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt className="font-semibold">If you approve:</dt>
          <dd>{consequence}</dd>
        </div>
      </dl>
      {customerNote ? (
        <figure className="rounded-lg border border-line bg-bg px-3 py-2">
          <figcaption className="text-sm text-muted">
            Customer's note (their words, not checked by us)
          </figcaption>
          <blockquote className="break-words">{customerNote}</blockquote>
        </figure>
      ) : null}
      {expiryNote ? <p className="text-sm text-muted">{expiryNote}</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button className="flex-1" disabled={busy} onClick={onApprove}>
          {busy
            ? "Working…"
            : (approveLabel ?? (amountCents != null ? `Approve ${euros(amountCents)}` : "Approve"))}
        </Button>
        {onEdit ? (
          <Button tone="quiet" className="flex-1" disabled={busy} onClick={onEdit}>
            Edit first
          </Button>
        ) : null}
        {onDecline ? (
          <Button tone="danger" className="flex-1" disabled={busy} onClick={onDecline}>
            Decline
          </Button>
        ) : null}
      </div>
      {declineNote ? <p className="text-sm text-muted">{declineNote}</p> : null}
      <ol aria-label="How an order is checked" className="flex flex-wrap gap-1.5">
        {APPROVAL_STEPS.map((step, index) => (
          <li
            key={step}
            aria-current={index === 2 ? "step" : undefined}
            className={`rounded-full px-2.5 py-1 text-xs leading-tight ${
              index === 2 ? "bg-primary font-semibold text-bg" : "border border-line text-muted"
            }`}
          >
            {index + 1}. {step}
          </li>
        ))}
      </ol>
    </Card>
  );
}
