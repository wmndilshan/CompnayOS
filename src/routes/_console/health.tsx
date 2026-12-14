import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, Table, Box, StatusIndicator, Button } from "@cloudscape-design/components";
import { getRuntimeHealth, postRunHealthSweep } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/health")({ component: HealthPage });

function HealthPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["runtime-health"], queryFn: () => getRuntimeHealth(), refetchInterval: 3000 });
  const sweep = useMutation({
    mutationFn: () => postRunHealthSweep(),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["runtime-health"] }),
  });

  return (
    <ContentLayout
      header={
        <Header variant="h1" description="Real AgentHealth snapshots — Watchdog assessment + RuntimeSupervisor recovery." actions={<Button loading={sweep.isPending} onClick={() => sweep.mutate()}>Run health sweep now</Button>}>
          Agent health
        </Header>
      }
    >
      <Table
        columnDefinitions={[
          { id: "run", header: "Run", cell: (r) => <Link to="/runs/$runId" params={{ runId: r.runId }}>{r.runId}</Link> },
          { id: "agent", header: "Agent", cell: (r) => r.agentId ?? "—" },
          { id: "state", header: "Run state", cell: (r) => r.state ?? "—" },
          { id: "health", header: "Health", cell: (r) => <StatusIndicator type={healthIndicator(r.health.status)}>{r.health.status}</StatusIndicator> },
          { id: "heartbeat", header: "Last heartbeat", cell: (r) => r.health.lastHeartbeatAt ?? "—" },
          { id: "progress", header: "Last progress", cell: (r) => r.health.lastProgressAt ?? "—" },
        ]}
        items={q.data ?? []}
        loading={q.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No health snapshots yet — they appear once a run emits activity signals.</Box>}
      />
    </ContentLayout>
  );
}

function healthIndicator(status: string): "success" | "warning" | "error" | "pending" {
  if (status === "HEALTHY") return "success";
  if (status === "DEGRADED") return "warning";
  if (status === "STALLED" || status === "LOOP_SUSPECTED" || status === "UNRESPONSIVE" || status === "RESOURCE_EXHAUSTED" || status === "CRASHED") return "error";
  return "pending";
}
