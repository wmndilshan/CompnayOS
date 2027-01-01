import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, Box, Button, ContentLayout, Header, Select, SpaceBetween, Table } from "@cloudscape-design/components";
import { getMe, getMembers, getOrganizations, postInvite, postMemberRole } from "@/lib/os/fns";
import { MEMBER_ROLES, type MemberRole } from "@/lib/os/domain/membership";

export const Route = createFileRoute("/_console/settings/members")({ component: MembersPage });

const ROLES = MEMBER_ROLES.map((role) => ({ value: role, label: role }));

function MembersPage() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: () => getMe() });
  const organizations = useQuery({ queryKey: ["organizations"], queryFn: () => getOrganizations() });
  const [chosen, setChosen] = useState<string | null>(null);
  const [inviteRole, setInviteRole] = useState<MemberRole>("operator");
  const organizationId = chosen ?? organizations.data?.[0]?.id ?? null;
  const mine = me.data?.memberships.find((m) => m.organizationId === organizationId)?.role;
  const members = useQuery({ queryKey: ["members", organizationId], queryFn: () => getMembers({ data: { organizationId: organizationId! } }), enabled: mine === "owner" || mine === "admin" });
  const invite = useMutation({ mutationFn: () => postInvite({ data: { organizationId: organizationId!, role: inviteRole } }) });
  const change = useMutation({
    mutationFn: (input: { userId: string; role: MemberRole | null }) => postMemberRole({ data: { organizationId: organizationId!, ...input } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["members", organizationId] }),
  });
  const owner = mine === "owner";

  return (
    <ContentLayout header={<Header variant="h1" description="Owners change members and policies. Admins change structure. Operators run agents. Viewers read.">Members</Header>}>
      <SpaceBetween size="l">
        <Select
          selectedOption={organizationId ? { value: organizationId, label: organizations.data?.find((o) => o.id === organizationId)?.name } : null}
          options={(organizations.data ?? []).map((o) => ({ value: o.id, label: o.name }))}
          onChange={(e) => setChosen(e.detail.selectedOption.value ?? null)}
          ariaLabel="Organization"
        />
        {owner ? (
          <SpaceBetween direction="horizontal" size="xs">
            <Select selectedOption={{ value: inviteRole, label: inviteRole }} options={ROLES} onChange={(e) => setInviteRole(e.detail.selectedOption.value as MemberRole)} ariaLabel="Role for the invitation" />
            <Button loading={invite.isPending} onClick={() => invite.mutate()}>Create invitation</Button>
          </SpaceBetween>
        ) : null}
        {invite.data ? <Alert type="success" header="Invitation code, shown once">{invite.data.code} (valid until {invite.data.expiresAt})</Alert> : null}
        {change.data?.ok === false ? <Alert type="error">Nothing changed. An organization must keep at least one owner.</Alert> : null}
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (m) => m.name },
            { id: "email", header: "Email", cell: (m) => m.email },
            {
              id: "role",
              header: "Role",
              cell: (m) => owner ? <Select selectedOption={{ value: m.role, label: m.role }} options={ROLES} onChange={(e) => change.mutate({ userId: m.userId, role: e.detail.selectedOption.value as MemberRole })} ariaLabel={`Role of ${m.name}`} /> : m.role,
            },
            { id: "remove", header: "Actions", cell: (m) => (owner ? <Button onClick={() => change.mutate({ userId: m.userId, role: null })}>Remove</Button> : null) },
          ]}
          items={members.data ?? []}
          loading={members.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">{mine === "owner" || mine === "admin" ? "No members." : "Only owners and admins can see members."}</Box>}
        />
      </SpaceBetween>
    </ContentLayout>
  );
}
