import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ContentLayout, Header, Table, Box } from "@cloudscape-design/components";
import { getAuditLog } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/audit")({ component: AuditPage });

function AuditPage() {
  const q = useQuery({ queryKey: ["audit-log", 200], queryFn: () => getAuditLog({ data: { limit: 200 } }), refetchInterval: 5000 });

  return (
    <ContentLayout header={<Header variant="h1" description="Real audit_events rows — every org/agent/credential/runtime action writes here.">Audit log</Header>}>
      <Table
        columnDefinitions={[
          { id: "time", header: "Time", cell: (e) => e.createdAt },
          { id: "actor", header: "Actor", cell: (e) => e.actor },
          { id: "action", header: "Action", cell: (e) => e.action },
          { id: "resource", header: "Resource", cell: (e) => (e.resourceType ? `${e.resourceType}:${e.resourceId}` : "—") },
          { id: "summary", header: "Summary", cell: (e) => e.summary },
        ]}
        items={q.data ?? []}
        loading={q.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No audit events yet.</Box>}
      />
    </ContentLayout>
  );
}
