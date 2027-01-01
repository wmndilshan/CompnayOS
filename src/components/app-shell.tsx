import { useState, type ReactNode } from "react";
import { AppLayout, SideNavigation, TopNavigation } from "@cloudscape-design/components";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { signOut } from "@/lib/auth/client";
import { useCurrentUser } from "@/lib/auth/use-current-user";

/** Real app shell — Cloudscape AppLayout + TopNavigation + SideNavigation.
 *  Every nav entry below points to a page backed by genuine PGLite/Neon data
 *  (org-store.ts, runtime/*) — nothing here routes to a demo/mock page. */

const NAV_ITEMS = [
  { type: "link" as const, text: "Dashboard", href: "/" },
  {
    type: "section" as const,
    text: "Organization",
    items: [
      { type: "link" as const, text: "Organizations", href: "/organizations" },
      { type: "link" as const, text: "Companies", href: "/companies" },
      { type: "link" as const, text: "Departments", href: "/departments" },
      { type: "link" as const, text: "Teams", href: "/teams" },
      { type: "link" as const, text: "Agents", href: "/agents" },
      { type: "link" as const, text: "Repositories", href: "/repositories" },
    ],
  },
  {
    type: "section" as const,
    text: "Runtime",
    items: [
      { type: "link" as const, text: "Agent runs", href: "/runs" },
      { type: "link" as const, text: "Approvals", href: "/approvals" },
      { type: "link" as const, text: "Agent health", href: "/health" },
      { type: "link" as const, text: "Background jobs", href: "/jobs" },
      { type: "link" as const, text: "Authority policies", href: "/authority" },
    ],
  },
  {
    type: "section" as const,
    text: "Settings",
    items: [
      { type: "link" as const, text: "Model providers", href: "/settings/providers" },
      { type: "link" as const, text: "Credentials", href: "/settings/credentials" },
      { type: "link" as const, text: "Members", href: "/settings/members" },
      { type: "link" as const, text: "Audit log", href: "/audit" },
    ],
  },
];

export function AppShell({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(true);
  const user = useCurrentUser();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <>
      <TopNavigation
        identity={{ href: "/", title: "Agentic Company OS", logo: { src: "/favicon.svg", alt: "Agentic Company OS" } }}
        utilities={[
          {
            type: "menu-dropdown",
            text: user?.displayName ?? user?.primaryEmail ?? "Account",
            iconName: "user-profile",
            items: [{ id: "sign-out", text: "Sign out" }],
            onItemClick: () => void signOut("/login"),
          },
        ]}
      />
      <AppLayout
        navigationOpen={navOpen}
        onNavigationChange={({ detail }) => setNavOpen(detail.open)}
        toolsHide
        navigation={
          <SideNavigation
            activeHref={pathname}
            header={{ href: "/", text: "Agentic Company OS" }}
            items={NAV_ITEMS}
            onFollow={(e) => {
              e.preventDefault();
              navigate({ to: e.detail.href });
            }}
          />
        }
        content={children}
      />
    </>
  );
}
