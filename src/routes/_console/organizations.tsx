import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, SpaceBetween, Table, Button, Modal, FormField, Input, Box } from "@cloudscape-design/components";
import { getOrganizations, postOrganization } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/organizations")({ component: OrganizationsPage });

function OrganizationsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["organizations"], queryFn: () => getOrganizations() });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");

  const create = useMutation({
    mutationFn: () => postOrganization({ data: { name, slug } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setSlug("");
      await qc.invalidateQueries({ queryKey: ["organizations"] });
    },
  });

  return (
    <ContentLayout header={<Header variant="h1" actions={<Button variant="primary" onClick={() => setOpen(true)}>Create organization</Button>}>Organizations</Header>}>
      <Table
        columnDefinitions={[
          { id: "name", header: "Name", cell: (o) => o.name },
          { id: "slug", header: "Slug", cell: (o) => o.slug },
          { id: "created", header: "Created", cell: (o) => o.createdAt },
        ]}
        items={q.data ?? []}
        loading={q.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No organizations yet.</Box>}
      />
      <Modal visible={open} onDismiss={() => setOpen(false)} header="Create organization" footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()} disabled={!name || !slug}>Create</Button>
          </SpaceBetween>
        </Box>
      }>
        <SpaceBetween size="m">
          <FormField label="Name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
          <FormField label="Slug"><Input value={slug} onChange={(e) => setSlug(e.detail.value)} /></FormField>
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
