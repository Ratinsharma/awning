import { createFileRoute, Link } from "@tanstack/react-router";
import { Shell } from "@/components/shell";

export const Route = createFileRoute("/")({
  component: Home,
  head: () => ({ meta: [{ title: "Awning — your chalkboard is the shop" }] }),
});

function Home() {
  return (
    <Shell>
      <p className="text-sm font-semibold uppercase tracking-widest text-primary">
        Chalkboard to checkout
      </p>
      <h1 className="max-w-xl text-4xl leading-tight">Your chalkboard is the shop.</h1>
      <p className="max-w-xl text-lg leading-relaxed text-muted">
        A customer — or their assistant — asks Linden for something that isn't on the board. The
        owner sees the ask, sets the price and allergens themselves, and the same customer can then
        buy it for pickup.
      </p>
      <img
        src="/boards/opening.jpg"
        alt="Sample chalkboard for Linden, a café with no website"
        width={1200}
        height={1600}
        decoding="async"
        className="mx-auto w-full max-w-md rounded-2xl border border-line"
      />
      <ol className="grid gap-2 sm:grid-cols-3">
        {[
          ["1", "Ask", "Someone asks for something missing. The ask is counted, not lost."],
          ["2", "Decide", "The owner adds it with their own price and allergens — never guessed."],
          ["3", "Buy", "The same customer orders and pays for pickup."],
        ].map(([n, title, body]) => (
          <li key={n} className="rounded-2xl border border-line bg-surface p-3">
            <p className="font-semibold text-primary">{n}</p>
            <p className="text-lg font-semibold">{title}</p>
            <p className="text-muted">{body}</p>
          </li>
        ))}
      </ol>
      <nav aria-label="Start" className="flex flex-col gap-2 sm:flex-row">
        <Link
          to="/judge"
          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-primary px-4 font-semibold text-bg hover:opacity-90"
        >
          Run the judge tour
        </Link>
        <Link
          to="/shop"
          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg border border-line px-4 font-medium text-fg"
        >
          Open the shop (owner)
        </Link>
        <Link
          to="/buy"
          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg border border-line px-4 font-medium text-fg"
        >
          See the board (buyer)
        </Link>
      </nav>
      <p className="leading-relaxed text-muted">
        Linden is a sample café, not a filmed owner. Until a payment account is connected, this is a
        demo and no real money moves. Prices and allergens are always set by the owner — Awning
        never invents them.
      </p>
    </Shell>
  );
}
