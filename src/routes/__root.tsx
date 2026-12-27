import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";
import { Shell } from "@/components/shell";
import { AuthProvider } from "@/lib/auth/provider";
import appCss from "../styles.css?url";

const APP_NAME = "Awning";

export const Route = createRootRoute({
  notFoundComponent: () => (
    <Shell>
      <h1 className="text-3xl">That page isn't on the board</h1>
      <p className="leading-relaxed text-muted">
        The link may be old or mistyped. Nothing was changed — pick a surface below.
      </p>
      <nav aria-label="Start again" className="flex flex-col gap-2 sm:flex-row">
        <Link
          to="/judge"
          className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-primary px-4 font-semibold text-bg"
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
    </Shell>
  ),
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      {
        name: "description",
        content: "A chalkboard shop, open to AI agents, paid through PayPal.",
      },
      { name: "theme-color", content: "#121410" },
      { property: "og:title", content: APP_NAME },
      {
        property: "og:description",
        content: "A chalkboard shop, open to AI agents, paid through PayPal.",
      },
      { property: "og:image", content: "/og.jpg" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Newsreader:opsz,wght@6..72,460;6..72,560;6..72,650&display=swap",
      },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  component: () => (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <AuthProvider>
          <Outlet />
        </AuthProvider>
        <Scripts />
      </body>
    </html>
  ),
});
