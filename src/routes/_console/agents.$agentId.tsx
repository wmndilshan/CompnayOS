import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, SpaceBetween, Container, ColumnLayout, Box, Button, Table, StatusIndicator } from "@cloudscape-design/components";
import { getAgent, getAgentRuns, postStartAgentRun } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/agents/$agentId")({ component: AgentDetailPage });

function AgentDetailPage() {
  const { agentId } = Route.useParams();
  const qc = useQueryClient();
  const agent = useQuery({ queryKey: ["agent", agentId], queryFn: () => getAgent({ data: { id: agentId } }) });
  const runs = useQuery({ queryKey: ["agent-runs", agentId], queryFn: () => getAgentRuns({ data: { agentId } }) });

  const start = useMutation({
    mutationFn: () => postStartAgentRun({ data: { agentId, actor: "human.operator" } }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["agent-runs", agentId] });
    },
  });

  return (
    <ContentLayout
      header={
        <Header variant="h1" description={agent.data?.role} actions={<Button variant="primary" loading={start.isPending} onClick={() => start.mutate()}>Start a new run</Button>}>
          {agent.data?.name ?? "Agent"}
        </Header>
      }
    >
      <SpaceBetween size="l">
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
