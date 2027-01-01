import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Box, Button, Container, FormField, Header, Input, SpaceBetween } from "@cloudscape-design/components";
import { getMe, postAcceptInvite, postOrganization } from "@/lib/os/fns";

/** A signed-in person who belongs to no organization sees only the way in:
 *  the setup code on a new installation, or an invitation code. */
export function MembershipGate({ children }: { children: ReactNode }) {
  const me = useQuery({ queryKey: ["me"], queryFn: () => getMe() });
  if (me.isError) return <Box padding="xxl"><Alert type="error" action={<Button onClick={() => void me.refetch()}>Retry</Button>}>Your membership could not be loaded.</Alert></Box>;
  if (!me.data) return null;
  if (me.data.memberships.length) return <>{children}</>;
  return <Box padding="xxl"><div style={{ maxWidth: 520, margin: "0 auto" }}>{me.data.needsSetup ? <Setup /> : <Join />}</div></Box>;
}

function Setup() {
  const qc = useQueryClient();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const create = useMutation({ mutationFn: () => postOrganization({ data: { name, slug, setupCode: code } }), onSuccess: () => qc.invalidateQueries() });
  return (
    <Container header={<Header variant="h1" description="You will own this installation. The setup code is printed in the server's console.">Set up CompanyOS</Header>}>
      <SpaceBetween size="m">
        {create.isError ? <Alert type="error">That setup code is not valid, or the name or slug is not allowed.</Alert> : null}
        <FormField label="Setup code"><Input value={code} type="password" onChange={(e) => setCode(e.detail.value)} /></FormField>
        <FormField label="Organization name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
        <FormField label="Slug" constraintText="Lower-case letters, digits and dashes."><Input value={slug} onChange={(e) => setSlug(e.detail.value)} /></FormField>
        <Button variant="primary" loading={create.isPending} disabled={!code || !name || !slug} onClick={() => create.mutate()}>Create organization</Button>
      </SpaceBetween>
    </Container>
  );
}

function Join() {
  const qc = useQueryClient();
  const [code, setCode] = useState("");
  const join = useMutation({ mutationFn: () => postAcceptInvite({ data: { code } }), onSuccess: () => qc.invalidateQueries() });
  return (
    <Container header={<Header variant="h1" description="Ask an organization owner for an invitation code.">Join an organization</Header>}>
      <SpaceBetween size="m">
        {join.isError ? <Alert type="error">That code is not valid, was already used, or has expired.</Alert> : null}
        <FormField label="Invitation code"><Input value={code} type="password" onChange={(e) => setCode(e.detail.value)} /></FormField>
        <Button variant="primary" loading={join.isPending} disabled={!code} onClick={() => join.mutate()}>Join</Button>
      </SpaceBetween>
    </Container>
  );
}
