import { AppShell } from "@/components/app-shell";
import { MembershipGate } from "@/components/membership-gate";
import { RedirectToSignIn, SignInGate } from "@/lib/auth/gates";
import { createFileRoute, Outlet } from "@tanstack/react-router";

/** These gates only choose what to draw. The server functions do the checking. */
export const Route = createFileRoute("/_console")({
  component: () => (
    <SignInGate fallback={<RedirectToSignIn />}>
      <MembershipGate>
        <AppShell>
          <Outlet />
        </AppShell>
      </MembershipGate>
    </SignInGate>
  ),
});
