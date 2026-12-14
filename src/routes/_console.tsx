import { AppShell } from "@/components/app-shell";
import { createFileRoute, Outlet } from "@tanstack/react-router";

export const Route = createFileRoute("/_console")({
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
});
