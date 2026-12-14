import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, SpaceBetween, Table, Button, Modal, FormField, Input, Select, Textarea, Box } from "@cloudscape-design/components";
import { getCompanies, getOrganizations, postCompany } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/companies")({ component: CompaniesPage });

function CompaniesPage() {
  const qc = useQueryClient();
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const organizations = useQuery({ queryKey: ["organizations"], queryFn: () => getOrganizations() });
  const [open, setOpen] = useState(false);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [mission, setMission] = useState("");

  const create = useMutation({
    mutationFn: () => postCompany({ data: { organizationId: orgId!, name, slug, mission } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setSlug("");
      setMission("");
      setOrgId(null);
      await qc.invalidateQueries({ queryKey: ["companies"] });
    },
  });

  const orgOptions = (organizations.data ?? []).map((o) => ({ label: o.name, value: o.id }));

  return (
    <ContentLayout
      header={
        <Header variant="h1" actions={<Button variant="primary" onClick={() => setOpen(true)} disabled={!organizations.data?.length}>Create company</Button>}>
          Companies
        </Header>
      }
    >
      {!organizations.isLoading && !organizations.data?.length ? (
        <Box textAlign="center" color="text-body-secondary" padding="l">
          Create an organization first — a company must belong to one.
        </Box>
      ) : (
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (c) => <Link to="/companies/$companyId" params={{ companyId: c.id }}>{c.name}</Link> },
            { id: "slug", header: "Slug", cell: (c) => c.slug },
            { id: "status", header: "Status", cell: (c) => c.status },
            { id: "mission", header: "Mission", cell: (c) => c.mission || "—" },
          ]}
          items={companies.data ?? []}
          loading={companies.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">No companies yet.</Box>}
        />
      )}
      <Modal
        visible={open}
        onDismiss={() => setOpen(false)}
        header="Create company"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()} disabled={!orgId || !name || !slug}>Create</Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          <FormField label="Organization">
            <Select selectedOption={orgOptions.find((o) => o.value === orgId) ?? null} onChange={(e) => setOrgId(e.detail.selectedOption.value ?? null)} options={orgOptions} placeholder="Choose an organization" />
          </FormField>
          <FormField label="Name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
          <FormField label="Slug"><Input value={slug} onChange={(e) => setSlug(e.detail.value)} /></FormField>
          <FormField label="Mission" description="Optional"><Textarea value={mission} onChange={(e) => setMission(e.detail.value)} /></FormField>
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
