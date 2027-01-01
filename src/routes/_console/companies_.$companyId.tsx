import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ContentLayout, Header, SpaceBetween, Table, Container, Box, ColumnLayout } from "@cloudscape-design/components";
import { getCompany, getDepartments, getTeams, getAgents } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/companies_/$companyId")({ component: CompanyDetailPage });

function CompanyDetailPage() {
  const { companyId } = Route.useParams();
  const company = useQuery({ queryKey: ["company", companyId], queryFn: () => getCompany({ data: { id: companyId } }) });
  const departments = useQuery({ queryKey: ["departments", companyId], queryFn: () => getDepartments({ data: { companyId } }) });
  const teams = useQuery({ queryKey: ["teams", companyId], queryFn: () => getTeams({ data: { companyId } }) });
  const agents = useQuery({ queryKey: ["agents", companyId], queryFn: () => getAgents({ data: { companyId } }) });

  return (
    <ContentLayout header={<Header variant="h1" description={company.data?.mission || undefined}>{company.data?.name ?? "Company"}</Header>}>
      <SpaceBetween size="l">
        <Container header={<Header variant="h2">Overview</Header>}>
          <ColumnLayout columns={3} variant="text-grid">
            <Box>
              <Box variant="awsui-key-label">Status</Box>
              <Box>{company.data?.status}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Slug</Box>
              <Box>{company.data?.slug}</Box>
            </Box>
            <Box>
              <Box variant="awsui-key-label">Agents</Box>
              <Box>{agents.data?.length ?? "—"}</Box>
            </Box>
          </ColumnLayout>
        </Container>

        <Container header={<Header variant="h2">Departments</Header>}>
          <Table
            columnDefinitions={[{ id: "name", header: "Name", cell: (d) => d.name }, { id: "created", header: "Created", cell: (d) => d.createdAt }]}
            items={departments.data ?? []}
            loading={departments.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No departments yet. Create one from the Departments page.</Box>}
          />
        </Container>

        <Container header={<Header variant="h2">Teams</Header>}>
          <Table
            columnDefinitions={[{ id: "name", header: "Name", cell: (t) => t.name }, { id: "department", header: "Department ID", cell: (t) => t.departmentId }]}
            items={teams.data ?? []}
            loading={teams.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No teams yet. Create one from the Teams page.</Box>}
          />
        </Container>

        <Container header={<Header variant="h2">Agents</Header>}>
          <Table
            columnDefinitions={[
              { id: "name", header: "Name", cell: (a) => <Link to="/agents/$agentId" params={{ agentId: a.id }}>{a.name}</Link> },
              { id: "role", header: "Role", cell: (a) => a.role },
              { id: "status", header: "Status", cell: (a) => a.status },
            ]}
            items={agents.data ?? []}
            loading={agents.isLoading}
            empty={<Box textAlign="center" color="text-body-secondary">No agents yet. Create one from the Agents page.</Box>}
          />
        </Container>
      </SpaceBetween>
    </ContentLayout>
  );
}
