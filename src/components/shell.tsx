import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";

const LINKS = [
  { to: "/shop", label: "Shop" },
  { to: "/buy", label: "Buyer" },
  { to: "/judge", label: "Judge" },
] as const;

export function Shell({
  children,
  wideBottomNav,
}: {
  children: ReactNode;
  wideBottomNav?: boolean;
}) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  return (
    <div className="min-h-screen overflow-x-hidden bg-bg text-fg">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-primary focus:px-4 focus:font-semibold focus:text-bg"
      >
        Skip to main content
      </a>
      <div className="awning" aria-hidden />
      <header className="sticky top-0 z-10 border-b border-line bg-bg/95 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 px-4 py-2">
          <Link
            to="/"
            aria-label="Awning — home"
            aria-current={path === "/" ? "page" : undefined}
            className="inline-flex min-h-11 shrink-0 items-center rounded-lg font-serif text-xl tracking-tight"
          >
            Awning
          </Link>
          <nav aria-label="Surfaces" className="flex min-w-0 gap-0.5">
            {LINKS.map((link) => {
              const on = path === link.to;
              return (
                <Link
                  key={link.to}
                  to={link.to}
                  aria-current={on ? "page" : undefined}
                  className={`inline-flex min-h-11 items-center rounded-lg px-2.5 hover:bg-surface hover:text-fg sm:px-3 ${
                    on
                      ? "bg-surface font-semibold text-fg underline decoration-primary decoration-2 underline-offset-4"
                      : "text-muted"
                  }`}
                >
                  {link.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6 outline-none ${wideBottomNav ? "pb-28" : ""}`}
      >
        {children}
      </main>
    </div>
  );
}
