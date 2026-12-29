import type { ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { AppShell } from "@astryxdesign/core/AppShell";
import { TopNav, TopNavItem } from "@astryxdesign/core/TopNav";
import { Stack } from "@astryxdesign/core/Stack";

const LINKS = [
  { href: "/shop", label: "Shop" },
  { href: "/buy", label: "Buyer" },
  { href: "/judge", label: "Judge" },
] as const;

export function Frame({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  return (
    <AppShell
      height="fill"
      topNav={
        <TopNav>
          <TopNavItem href="/" label="Awning" isSelected={path === "/"} />
          {LINKS.map((link) => (
            <TopNavItem
              key={link.href}
              href={link.href}
              label={link.label}
              isSelected={path === link.href}
            />
          ))}
        </TopNav>
      }
    >
      <Stack direction="vertical" gap={4} padding={4} maxWidth="48rem">
        {children}
      </Stack>
    </AppShell>
  );
}
