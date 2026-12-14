import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ContentLayout, Header, SpaceBetween, ColumnLayout, Container, Box, Table, StatusIndicator } from "@cloudscape-design/components";
import { getCompanies, getAgents, getAgentRuns, getRuntimeApprovals, getJobCounts, getAuditLog } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/")({ component: DashboardPage });

function DashboardPage() {
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const agents = useQuery({ queryKey: ["agents", {}], queryFn: () => getAgents({ data: {} }) });
  const runs = useQuery({ queryKey: ["agent-runs", {}], queryFn: () => getAgentRuns({ data: { limit: 10 } }) });
  const approvals = useQuery({ queryKey: ["runtime-approvals"], queryFn: () => getRuntimeApprovals() });
  const jobCounts = useQuery({ queryKey: ["job-counts"], queryFn: () => getJobCounts() });
  const audit = useQuery({ queryKey: ["audit-log", { limit: 10 }], queryFn: () => getAuditLog({ data: { limit: 10 } }) });

  const pendingApprovals = (approvals.data ?? []).filter((a) => a.status === "PENDING").length;
  const activeRuns = (runs.data ?? []).filter((r) => !["COMPLETED", "FAILED", "CANCELLED"].includes(r.state)).length;

  return (
    <ContentLayout header={<Header variant="h1" description="Live counts from the real runtime database — no seeded or simulated data.">Dashboard</Header>}>
      <SpaceBetween size="l">
        <ColumnLayout columns={5} variant="text-grid">
          <Box>
            <Box variant="awsui-key-label">Companies</Box>
            <Box fontSize="display-l">{companies.data?.length ?? "—"}</Box>
          </Box>
          <Box>
            <Box variant="awsui-key-label">Agents</Box>
            <Box fontSize="display-l">{agents.data?.length ?? "—"}</Box>
          </Box>
          <Box>
            <Box variant="awsui-key-label">Active agent runs</Box>
            <Box fontSize="display-l">{runs.isLoading ? "—" : activeRuns}</Box>
          </Box>
          <Box>
            <Box variant="awsui-key-label">Pending approvals</Box>
            <Box fontSize="display-l">{approvals.isLoading ? "—" : pendingApprovals}</Box>
          </Box>
          <Box>
            <Box variant="awsui-key-label">Queued jobs</Box>
            <Box fontSize="display-l">{jobCounts.data ? jobCounts.data.QUEUED : "—"}</Box>
          </Box>
        </ColumnLayout>

        <Container header={<Header variant="h2">Recent agent runs</Header>}>
          <Table
            columnDefinitions={[
              { id: "id", header: "Run", cell: (r) => <Link to="/runs/$runId" params={{ runId: r.id }}>{r.id}</Link> },
              { id: "agent", header: "Agent", cell: (r) => r.agentId },
              { id: "state", header: "State", cell: (r) => <StatusIndicator type={stateIndicator(r.state)}>{r.state}</StatusIndicator> },
              { id: "updated", header: "Updated", cell: (r) => r.updatedAt },
            ]}
            items={runs.data ?? []}
            loading={runs.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No agent runs yet — start one from the Agent runs page.</Box>}
          />
        </Container>

        <Container header={<Header variant="h2">Recent audit events</Header>}>
          <Table
            columnDefinitions={[
              { id: "time", header: "Time", cell: (e) => e.createdAt },
              { id: "actor", header: "Actor", cell: (e) => e.actor },
              { id: "action", header: "Action", cell: (e) => e.action },
              { id: "summary", header: "Summary", cell: (e) => e.summary },
            ]}
            items={audit.data ?? []}
            loading={audit.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No audit events yet.</Box>}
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
