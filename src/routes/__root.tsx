import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { Theme } from "@astryxdesign/core/theme";
import { AuthProvider } from "@/lib/auth/provider";
import { PreviewHostBridge } from "@/components/preview-host-bridge";
import { awningTheme } from "@/themes/awning/awningTheme";
import "@fontsource/inter";
import resetCss from "@astryxdesign/core/reset.css?url";
import astryxCss from "@astryxdesign/core/astryx.css?url";
import awningCss from "@/themes/awning/awning.css?url";
import appCss from "../styles.css?url";

const APP_NAME = "Awning";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "description", content: "A chalkboard shop, open to AI agents, paid through PayPal." },
      { name: "theme-color", content: "#F7F3EE" },
      { name: "color-scheme", content: "light" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: resetCss },
      { rel: "stylesheet", href: astryxCss },
      { rel: "stylesheet", href: awningCss },
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/__grok/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/__grok/icon-180.png" },
    ],
  }),
  component: () => (
    <html lang="en" style={{ colorScheme: "light" }} suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <Theme theme={awningTheme} mode="light">
          <PreviewHostBridge />
          <AuthProvider>
            <Outlet />
          </AuthProvider>
          <Scripts />
        </Theme>
      </body>
    </html>
  ),
});
