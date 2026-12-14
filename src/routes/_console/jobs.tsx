import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContentLayout, Header, Table, Box, StatusIndicator, Button, ColumnLayout, Container } from "@cloudscape-design/components";
import { getJobs, getJobCounts, postCancelJob } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/jobs")({ component: JobsPage });

function JobsPage() {
  const qc = useQueryClient();
  const counts = useQuery({ queryKey: ["job-counts"], queryFn: () => getJobCounts(), refetchInterval: 3000 });
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: () => getJobs({ data: {} }), refetchInterval: 3000 });
  const cancel = useMutation({
    mutationFn: (id: string) => postCancelJob({ data: { id, actor: "human.operator" } }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["jobs"] });
      await qc.invalidateQueries({ queryKey: ["job-counts"] });
    },
  });

  return (
    <ContentLayout header={<Header variant="h1" description="Real durable background jobs — worker leases, retry/backoff, dead-letter.">Background jobs</Header>}>
      <Container header={<Header variant="h2">Counts</Header>}>
        <ColumnLayout columns={4} variant="text-grid">
          {(["QUEUED", "RUNNING", "RETRY_WAIT", "DEAD_LETTER"] as const).map((state) => (
            <Box key={state}>
              <Box variant="awsui-key-label">{state}</Box>
              <Box fontSize="display-l">{counts.data?.[state] ?? "—"}</Box>
            </Box>
          ))}
        </ColumnLayout>
      </Container>
      <Table
        columnDefinitions={[
          { id: "type", header: "Type", cell: (j) => j.type },
          { id: "state", header: "State", cell: (j) => <StatusIndicator type={jobIndicator(j.state)}>{j.state}</StatusIndicator> },
          { id: "attempt", header: "Attempt", cell: (j) => `${j.attempt}/${j.maxAttempts}` },
          { id: "available", header: "Available at", cell: (j) => j.availableAt },
          { id: "error", header: "Last error", cell: (j) => j.lastErrorMessage ?? "—" },
          {
            id: "actions",
            header: "Actions",
            cell: (j) => (["QUEUED", "CLAIMED", "RETRY_WAIT"].includes(j.state) ? <Button onClick={() => cancel.mutate(j.id)}>Cancel</Button> : null),
          },
        ]}
        items={jobs.data ?? []}
        loading={jobs.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No jobs yet.</Box>}
      />
    </ContentLayout>
  );
}

function jobIndicator(state: string): "success" | "error" | "in-progress" | "stopped" | "pending" {
  if (state === "SUCCEEDED") return "success";
  if (state === "FAILED" || state === "DEAD_LETTER") return "error";
  if (state === "CANCELLED") return "stopped";
  if (state === "RUNNING" || state === "CLAIMED") return "in-progress";
  return "pending";
}
