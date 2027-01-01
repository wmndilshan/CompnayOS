import { useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, SpaceBetween, Container, ColumnLayout, Box, Button, Table, StatusIndicator, Form, FormField, Textarea, Select, Input } from "@cloudscape-design/components";
import { getAgent, getAgentRuns, getRepositories, postAgentAvailability, postStartAgentRun } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/agents_/$agentId")({ component: AgentDetailPage });

function AgentDetailPage() {
  const { agentId } = Route.useParams();
  const qc = useQueryClient();
  const agent = useQuery({ queryKey: ["agent", agentId], queryFn: () => getAgent({ data: { id: agentId } }) });
  const runs = useQuery({ queryKey: ["agent-runs", agentId], queryFn: () => getAgentRuns({ data: { agentId } }) });

  const repositories = useQuery({ queryKey: ["repositories"], queryFn: () => getRepositories({ data: {} }) });
  const navigate = useNavigate();
  const [work, setWork] = useState({ objective: "", acceptance: "", repositoryId: "", dollars: "", priority: "0" });
  const options = (repositories.data ?? []).filter((r) => r.companyId === agent.data?.companyId && r.workspaceId).map((r) => ({ value: r.id, label: r.name }));

  const priorities = [{ value: "0", label: "Normal" }, { value: "1", label: "High" }, { value: "2", label: "Urgent" }];

  const start = useMutation({
    mutationFn: () => {
      const costMicroUsd = Math.round(Number(work.dollars) * 1e6);
      return postStartAgentRun({ data: { agentId, objective: work.objective, acceptance: work.acceptance, repositoryId: work.repositoryId || undefined, priority: Number(work.priority), ...(costMicroUsd > 0 ? { missionLimits: { costMicroUsd } } : {}) } });
    },
    onSuccess: (run) => navigate({ to: "/runs/$runId", params: { runId: run.id } }),
  });
  const available = agent.data?.status !== "unavailable";
  const availability = useMutation({
    mutationFn: () => postAgentAvailability({ data: { agentId, available: !available } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["agent", agentId] }),
  });

  return (
    <ContentLayout
      header={
        <Header variant="h1" description={agent.data?.role} actions={<Button loading={availability.isPending} onClick={() => availability.mutate()}>{available ? "Mark unavailable" : "Mark available"}</Button>}>
          {agent.data?.name ?? "Agent"}
        </Header>
      }
    >
      <SpaceBetween size="l">
        <Container header={<Header variant="h2" description="The agent works on its own and stops when it is done, stuck, out of budget, or needs you.">Give work</Header>}>
          <form onSubmit={(e) => (e.preventDefault(), start.mutate())}>
            <Form actions={<Button variant="primary" formAction="submit" loading={start.isPending} disabled={!work.objective.trim() || !available}>Start</Button>} errorText={start.isError ? (start.error as Error).message : undefined}>
              <SpaceBetween size="m">
                <FormField label="Objective"><Textarea value={work.objective} onChange={(e) => setWork({ ...work, objective: e.detail.value })} /></FormField>
                <FormField label="Done when" description="Optional"><Textarea rows={2} value={work.acceptance} onChange={(e) => setWork({ ...work, acceptance: e.detail.value })} /></FormField>
                <FormField label="Repository" description="Optional"><Select placeholder="None" selectedOption={options.find((o) => o.value === work.repositoryId) ?? null} options={options} onChange={(e) => setWork({ ...work, repositoryId: e.detail.selectedOption.value! })} /></FormField>
                <FormField label="Priority" description="Who goes first when not everything can run at once"><Select selectedOption={priorities.find((p) => p.value === work.priority)!} options={priorities} onChange={(e) => setWork({ ...work, priority: e.detail.selectedOption.value! })} /></FormField>
                <FormField label="Spending limit in US dollars" description="For everything this work leads to. $3 if empty."><Input type="number" inputMode="decimal" value={work.dollars} onChange={(e) => setWork({ ...work, dollars: e.detail.value })} /></FormField>
              </SpaceBetween>
            </Form>
          </form>
        </Container>

        <Container header={<Header variant="h2">Overview</Header>}>
          <ColumnLayout columns={3} variant="text-grid">
            <Box>
              <Box variant="awsui-key-label">Status</Box>
              <Box>{agent.data?.status}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Authority level</Box>
              <Box>{agent.data?.authorityLevel ?? "default (role-derived)"}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Description</Box>
              <Box>{agent.data?.description || "—"}</Box>
            </Box>
          </ColumnLayout>
        </Container>

        <Container header={<Header variant="h2">Runs</Header>}>
          <Table
            columnDefinitions={[
              { id: "id", header: "Run", cell: (r) => <Link to="/runs/$runId" params={{ runId: r.id }}>{r.id}</Link> },
              { id: "state", header: "State", cell: (r) => <StatusIndicator type={stateIndicator(r.state)}>{r.state}</StatusIndicator> },
              { id: "attempt", header: "Attempt", cell: (r) => r.attempt },
              { id: "created", header: "Created", cell: (r) => r.createdAt },
            ]}
            items={runs.data ?? []}
            loading={runs.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No runs yet for this agent.</Box>}
          />
        </Container>
      </SpaceBetween>
    </ContentLayout>
  );
}

function stateIndicator(state: string): "success" | "error" | "in-progress" | "stopped" | "pending" {
  if (state === "COMPLETED") return "success";
  if (state === "FAILED") return "error";
  if (state === "CANCELLED") return "stopped";
  if (["EXECUTING", "PLANNING", "VALIDATING", "RESOLVING_CONTEXT", "PREPARING"].includes(state)) return "in-progress";
  return "pending";
}
