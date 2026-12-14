import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, SpaceBetween, Table, Button, Modal, FormField, Input, Select, Box } from "@cloudscape-design/components";
import { getDepartments, getCompanies, postDepartment } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/departments")({ component: DepartmentsPage });

function DepartmentsPage() {
  const qc = useQueryClient();
  const departments = useQuery({ queryKey: ["departments", {}], queryFn: () => getDepartments({ data: {} }) });
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [name, setName] = useState("");

  const create = useMutation({
    mutationFn: () => postDepartment({ data: { companyId: companyId!, name } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setCompanyId(null);
      await qc.invalidateQueries({ queryKey: ["departments"] });
    },
  });

  const companyOptions = (companies.data ?? []).map((c) => ({ label: c.name, value: c.id }));
  const companyName = (id: string) => companies.data?.find((c) => c.id === id)?.name ?? id;

  return (
    <ContentLayout header={<Header variant="h1" actions={<Button variant="primary" onClick={() => setOpen(true)} disabled={!companies.data?.length}>Create department</Button>}>Departments</Header>}>
      {!companies.isLoading && !companies.data?.length ? (
        <Box textAlign="center" color="text-body-secondary" padding="l">Create a company first.</Box>
      ) : (
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (d) => d.name },
            { id: "company", header: "Company", cell: (d) => companyName(d.companyId) },
            { id: "created", header: "Created", cell: (d) => d.createdAt },
          ]}
          items={departments.data ?? []}
          loading={departments.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">No departments yet.</Box>}
        />
      )}
      <Modal
        visible={open}
        onDismiss={() => setOpen(false)}
        header="Create department"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()} disabled={!companyId || !name}>Create</Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          <FormField label="Company">
            <Select selectedOption={companyOptions.find((o) => o.value === companyId) ?? null} onChange={(e) => setCompanyId(e.detail.selectedOption.value ?? null)} options={companyOptions} placeholder="Choose a company" />
          </FormField>
          <FormField label="Name"><Input value={name} onChange={(e) => setName(e.detail.value)} /></FormField>
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
