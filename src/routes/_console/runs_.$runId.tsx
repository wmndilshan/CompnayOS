import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, SpaceBetween, Container, ColumnLayout, Box, Button, Table, StatusIndicator } from "@cloudscape-design/components";
import { RunWork } from "@/components/run-work";
import { getAgentRun, postCancelAgentRun, postPauseAgentRun, postTakeOverAgentRun } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/runs_/$runId")({ component: RunDetailPage });

function RunDetailPage() {
  const { runId } = Route.useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["agent-run", runId], queryFn: () => getAgentRun({ data: { id: runId } }), refetchInterval: 2000 });

  const cancel = useMutation({
    mutationFn: () => postCancelAgentRun({ data: { runId, reason: "Cancelled from console" } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  });
  const pause = useMutation({
    mutationFn: () => postPauseAgentRun({ data: { runId, reason: "Paused from console" } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  });

  const takeOver = useMutation({
    mutationFn: () => postTakeOverAgentRun({ data: { runId, reason: "Taken over from console" } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  });

  const run = q.data?.run;
  const terminal = run ? ["COMPLETED", "FAILED", "CANCELLED"].includes(run.state) : true;

  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description={run?.agentId}
          actions={
            <SpaceBetween direction="horizontal" size="xs">
              <Button onClick={() => void navigate({ to: "/runs/$runId/studio", params: { runId } })}>Open studio</Button>
              <Button loading={pause.isPending} disabled={terminal} onClick={() => pause.mutate()}>Request pause</Button>
              <Button loading={takeOver.isPending} disabled={terminal} onClick={() => takeOver.mutate()}>Take over</Button>
              <Button loading={cancel.isPending} disabled={terminal} onClick={() => cancel.mutate()}>Request cancel</Button>
            </SpaceBetween>
          }
        >
          {runId}
        </Header>
      }
    >
      <SpaceBetween size="l">
        {run ? <RunWork run={run} /> : null}
        <Container header={<Header variant="h2">State</Header>}>
          <ColumnLayout columns={4} variant="text-grid">
            <Box>
              <Box variant="awsui-key-label">State</Box>
              <Box>{run?.state}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Attempt</Box>
              <Box>{run?.attempt}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Blocked reason</Box>
              <Box>{run?.blockedReason ?? "—"}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Failure reason</Box>
              <Box>{run?.failureReason ?? "—"}</Box>
            </Box>
          </ColumnLayout>
        </Container>

        {q.data?.health ? (
          <Container header={<Header variant="h2">Health</Header>}>
            <ColumnLayout columns={3} variant="text-grid">
              <Box>
                <Box variant="awsui-key-label">Status</Box>
                <Box>{q.data.health.status}</Box>
              </Box>
              <Box>
                <Box variant="awsui-key-label">Last heartbeat</Box>
                <Box>{q.data.health.lastHeartbeatAt ?? "—"}</Box>
              </Box>
              <Box>
                <Box variant="awsui-key-label">Last progress</Box>
                <Box>{q.data.health.lastProgressAt ?? "—"}</Box>
              </Box>
            </ColumnLayout>
          </Container>
        ) : null}

        <Container header={<Header variant="h2">State timeline</Header>}>
          <Table
            columnDefinitions={[
              { id: "time", header: "Time", cell: (e) => e.createdAt },
              { id: "from", header: "From", cell: (e) => e.fromState ?? "—" },
              { id: "to", header: "To", cell: (e) => <StatusIndicator type="in-progress">{e.toState}</StatusIndicator> },
              { id: "reason", header: "Reason", cell: (e) => e.reason ?? "—" },
              { id: "actor", header: "Actor", cell: (e) => e.actor ?? "—" },
            ]}
            items={q.data?.events ?? []}
            loading={q.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No events yet.</Box>}
          />
        </Container>

        <Container header={<Header variant="h2">Tool executions</Header>}>
          <Table
            columnDefinitions={[
              { id: "tool", header: "Tool", cell: (t) => t.toolId },
              { id: "state", header: "State", cell: (t) => t.state },
              { id: "risk", header: "Risk", cell: (t) => t.risk },
              { id: "failure", header: "Failure", cell: (t) => t.failureMessage ?? "—" },
            ]}
            items={q.data?.toolExecutions ?? []}
            loading={q.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No tool executions yet.</Box>}
          />
        </Container>

        <Container header={<Header variant="h2">Control requests</Header>}>
          <Table
            columnDefinitions={[
              { id: "type", header: "Type", cell: (c) => c.type },
              { id: "status", header: "Status", cell: (c) => c.status },
              { id: "requestedBy", header: "Requested by", cell: (c) => c.requestedBy },
              { id: "reason", header: "Reason", cell: (c) => c.reason ?? "—" },
            ]}
            items={q.data?.controlRequests ?? []}
            loading={q.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No control requests yet.</Box>}
          />
        </Container>
      </SpaceBetween>
    </ContentLayout>
  );
}
