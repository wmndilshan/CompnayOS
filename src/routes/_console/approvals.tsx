import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, Table, Box, StatusIndicator, Button, Modal, SpaceBetween, FormField, Textarea } from "@cloudscape-design/components";
import { getRuntimeApprovals, postRuntimeApprovalDecide } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/approvals")({ component: ApprovalsPage });

type Approval = Awaited<ReturnType<typeof getRuntimeApprovals>>[number];

function ApprovalsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["runtime-approvals"], queryFn: () => getRuntimeApprovals(), refetchInterval: 3000 });
  const [selected, setSelected] = useState<Approval | null>(null);
  const [decisionReason, setDecisionReason] = useState("");

  const decide = useMutation({
    mutationFn: (approve: boolean) => postRuntimeApprovalDecide({ data: { requestId: selected!.id, approve, decisionReason } }),
    onSuccess: async (result) => {
      if (result.authorized) setSelected(null);
      setDecisionReason("");
      await qc.invalidateQueries({ queryKey: ["runtime-approvals"] });
    },
  });

  return (
    <ContentLayout header={<Header variant="h1" description="Real ApprovalRequest rows — every decision is re-checked against the Authority Engine server-side.">Approvals</Header>}>
      <Table
        columnDefinitions={[
          { id: "action", header: "Action", cell: (a) => a.actionType },
          { id: "risk", header: "Risk", cell: (a) => a.risk },
          { id: "run", header: "Agent run", cell: (a) => <Link to="/runs/$runId" params={{ runId: a.agentRunId }}>{a.agentRunId}</Link> },
          { id: "status", header: "Status", cell: (a) => <StatusIndicator type={a.status === "APPROVED" ? "success" : a.status === "REJECTED" ? "error" : a.status === "PENDING" ? "pending" : "stopped"}>{a.status}</StatusIndicator> },
          { id: "requested", header: "Requested", cell: (a) => a.requestedAt },
          {
            id: "actions",
            header: "Actions",
            cell: (a) => (a.status === "PENDING" ? <Button onClick={() => setSelected(a)}>Decide</Button> : null),
          },
        ]}
        items={q.data ?? []}
        loading={q.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No approval requests yet.</Box>}
      />
      <Modal
        visible={Boolean(selected)}
        onDismiss={() => setSelected(null)}
        header={selected?.actionType}
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setSelected(null)}>Cancel</Button>
              <Button loading={decide.isPending} onClick={() => decide.mutate(false)}>Reject</Button>
              <Button variant="primary" loading={decide.isPending} onClick={() => decide.mutate(true)}>Approve</Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          <Box>Risk: {selected?.risk}</Box>
          <Box>Reason: {selected?.reason ?? "—"}</Box>
          <FormField label="What the agent wants to do">
            <Box variant="pre"><span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{selected?.input}</span></Box>
          </FormField>
          <FormField label="Decision reason" description="Optional">
            <Textarea value={decisionReason} onChange={(e) => setDecisionReason(e.detail.value)} />
          </FormField>
          {decide.isError || decide.data?.authorized === false ? <Box color="text-status-error">Not decided. Your role may not cover this risk, or the request is no longer pending.</Box> : null}
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
