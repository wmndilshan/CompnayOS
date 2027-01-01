import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, Table, Box, Container, KeyValuePairs, SpaceBetween, StatusIndicator, Button } from "@cloudscape-design/components";
import { getMachine, getRuntimeHealth, postRunHealthSweep } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/health")({ component: HealthPage });

function HealthPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["runtime-health"], queryFn: () => getRuntimeHealth(), refetchInterval: 3000 });
  const machine = useQuery({ queryKey: ["machine"], queryFn: () => getMachine(), refetchInterval: 3000 }).data;
  const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;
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
      <SpaceBetween size="l">
      {machine ? (
        <Container header={<Header variant="h2" description="Checks start when the memory and the cores they need are free. Until then they wait, and the wait does not count as their time.">This machine</Header>}>
          <KeyValuePairs
            columns={4}
            items={[
              { label: "Work", value: `${machine.running} running, ${machine.waiting} waiting` },
              { label: "Memory promised", value: `${gb(machine.memoryReserved)}, ${gb(machine.memoryAvailable)} of ${gb(machine.memoryTotal)} free` },
              { label: "Cores promised", value: `${machine.coresReserved} of ${machine.cores}` },
              { label: "Memory pressure", value: <StatusIndicator type={machine.memoryPressure > 20 ? "warning" : "success"}>{machine.memoryPressure.toFixed(0)} %</StatusIndicator> },
            ]}
          />
        </Container>
      ) : null}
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
      </SpaceBetween>
    </ContentLayout>
  );
}

function healthIndicator(status: string): "success" | "warning" | "error" | "pending" {
  if (status === "HEALTHY") return "success";
  if (status === "DEGRADED") return "warning";
  if (status === "STALLED" || status === "LOOP_SUSPECTED" || status === "UNRESPONSIVE" || status === "RESOURCE_EXHAUSTED" || status === "CRASHED") return "error";
  return "pending";
}
