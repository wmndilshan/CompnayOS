import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, SpaceBetween, Table, Button, Modal, FormField, Input, Select, Textarea, Box, StatusIndicator } from "@cloudscape-design/components";
import { getAgents, getCompanies, getTeams, postAgent } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/agents")({ component: AgentsPage });

function AgentsPage() {
  const qc = useQueryClient();
  const agents = useQuery({ queryKey: ["agents", {}], queryFn: () => getAgents({ data: {} }) });
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [teamId, setTeamId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [description, setDescription] = useState("");
  const teams = useQuery({ queryKey: ["teams", companyId], queryFn: () => getTeams({ data: { companyId: companyId ?? undefined } }), enabled: Boolean(companyId) });

  const create = useMutation({
    mutationFn: () => postAgent({ data: { companyId: companyId!, teamId, name, role, description } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setRole("");
      setDescription("");
      setCompanyId(null);
      setTeamId(null);
      await qc.invalidateQueries({ queryKey: ["agents"] });
    },
  });

  const companyOptions = (companies.data ?? []).map((c) => ({ label: c.name, value: c.id }));
  const teamOptions = (teams.data ?? []).map((t) => ({ label: t.name, value: t.id }));
  const companyName = (id: string) => companies.data?.find((c) => c.id === id)?.name ?? id;

  return (
    <ContentLayout header={<Header variant="h1" actions={<Button variant="primary" onClick={() => setOpen(true)} disabled={!companies.data?.length}>Create agent</Button>}>Agents</Header>}>
      {!companies.isLoading && !companies.data?.length ? (
        <Box textAlign="center" color="text-body-secondary" padding="l">Create a company first.</Box>
      ) : (
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (a) => <Link to="/agents/$agentId" params={{ agentId: a.id }}>{a.name}</Link> },
            { id: "role", header: "Role", cell: (a) => a.role },
            { id: "company", header: "Company", cell: (a) => companyName(a.companyId) },
            { id: "status", header: "Status", cell: (a) => <StatusIndicator type={a.status === "idle" ? "pending" : "in-progress"}>{a.status}</StatusIndicator> },
          ]}
          items={agents.data ?? []}
          loading={agents.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">No agents yet.</Box>}
        />
      )}
      <Modal
        visible={open}
        onDismiss={() => setOpen(false)}
        header="Create agent"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()} disabled={!companyId || !name || !role}>Create</Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          <FormField label="Company">
            <Select selectedOption={companyOptions.find((o) => o.value === companyId) ?? null} onChange={(e) => { setCompanyId(e.detail.selectedOption.value ?? null); setTeamId(null); }} options={companyOptions} placeholder="Choose a company" />
          </FormField>
          <FormField label="Team" description="Optional">
            <Select selectedOption={teamOptions.find((o) => o.value === teamId) ?? null} onChange={(e) => setTeamId(e.detail.selectedOption.value ?? null)} options={teamOptions} placeholder="Choose a team" disabled={!companyId} />
          </FormField>
          <FormField label="Name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
          <FormField label="Role" description="Determines the agent's real tool list (Permission Gateway) and default authority level.">
            <Input value={role} onChange={(e) => setRole(e.detail.value)} placeholder="e.g. Backend Engineer" />
          </FormField>
          <FormField label="Description" description="Optional"><Textarea value={description} onChange={(e) => setDescription(e.detail.value)} /></FormField>
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
