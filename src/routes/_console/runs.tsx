import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ContentLayout, Header, Table, Box, StatusIndicator } from "@cloudscape-design/components";
import { getAgentRuns } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/runs")({ component: RunsPage });

function RunsPage() {
  const runs = useQuery({ queryKey: ["agent-runs", {}], queryFn: () => getAgentRuns({ data: { limit: 100 } }) });

  return (
    <ContentLayout header={<Header variant="h1" description="Every real AgentRun row — start one from an agent's detail page.">Agent runs</Header>}>
      <Table
        columnDefinitions={[
          { id: "id", header: "Run", cell: (r) => <Link to="/runs/$runId" params={{ runId: r.id }}>{r.id}</Link> },
          { id: "agent", header: "Agent", cell: (r) => r.agentId },
          { id: "state", header: "State", cell: (r) => <StatusIndicator type={stateIndicator(r.state)}>{r.state}</StatusIndicator> },
          { id: "attempt", header: "Attempt", cell: (r) => r.attempt },
          { id: "blocked", header: "Blocked reason", cell: (r) => r.blockedReason ?? "—" },
          { id: "updated", header: "Updated", cell: (r) => r.updatedAt },
        ]}
        items={runs.data ?? []}
        loading={runs.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No agent runs yet.</Box>}
      />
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
