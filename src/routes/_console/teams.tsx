import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, SpaceBetween, Table, Button, Modal, FormField, Input, Select, Box } from "@cloudscape-design/components";
import { getTeams, getCompanies, getDepartments, postTeam } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/teams")({ component: TeamsPage });

function TeamsPage() {
  const qc = useQueryClient();
  const teams = useQuery({ queryKey: ["teams", {}], queryFn: () => getTeams({ data: {} }) });
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const departments = useQuery({ queryKey: ["departments", companyId], queryFn: () => getDepartments({ data: { companyId: companyId ?? undefined } }), enabled: Boolean(companyId) });

  const create = useMutation({
    mutationFn: () => postTeam({ data: { companyId: companyId!, departmentId: departmentId!, name } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setCompanyId(null);
      setDepartmentId(null);
      await qc.invalidateQueries({ queryKey: ["teams"] });
    },
  });

  const companyOptions = (companies.data ?? []).map((c) => ({ label: c.name, value: c.id }));
  const departmentOptions = (departments.data ?? []).map((d) => ({ label: d.name, value: d.id }));
  const companyName = (id: string) => companies.data?.find((c) => c.id === id)?.name ?? id;

  return (
    <ContentLayout header={<Header variant="h1" actions={<Button variant="primary" onClick={() => setOpen(true)} disabled={!companies.data?.length}>Create team</Button>}>Teams</Header>}>
      {!companies.isLoading && !companies.data?.length ? (
        <Box textAlign="center" color="text-body-secondary" padding="l">Create a company and department first.</Box>
      ) : (
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (t) => t.name },
            { id: "company", header: "Company", cell: (t) => companyName(t.companyId) },
            { id: "created", header: "Created", cell: (t) => t.createdAt },
          ]}
          items={teams.data ?? []}
          loading={teams.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">No teams yet.</Box>}
        />
      )}
      <Modal
        visible={open}
        onDismiss={() => setOpen(false)}
        header="Create team"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()} disabled={!companyId || !departmentId || !name}>Create</Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          <FormField label="Company">
            <Select selectedOption={companyOptions.find((o) => o.value === companyId) ?? null} onChange={(e) => { setCompanyId(e.detail.selectedOption.value ?? null); setDepartmentId(null); }} options={companyOptions} placeholder="Choose a company" />
          </FormField>
          <FormField label="Department">
            <Select selectedOption={departmentOptions.find((o) => o.value === departmentId) ?? null} onChange={(e) => setDepartmentId(e.detail.selectedOption.value ?? null)} options={departmentOptions} placeholder="Choose a department" disabled={!companyId} />
          </FormField>
          <FormField label="Name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
