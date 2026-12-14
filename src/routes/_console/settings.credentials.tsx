import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, Table, Box, Button, Modal, SpaceBetween, FormField, Input, Select, StatusIndicator } from "@cloudscape-design/components";
import { getCredentials, postCredential, postCredentialDelete, postCredentialTest, getCompanies } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/settings/credentials")({ component: CredentialsPage });

function CredentialsPage() {
  const qc = useQueryClient();
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const creds = useQuery({ queryKey: ["credentials"], queryFn: () => getCredentials({ data: {} }) });

  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState("");
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("");
  const [kind, setKind] = useState("api_key");
  const [fieldName, setFieldName] = useState("apiKey");
  const [fieldValue, setFieldValue] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; reason?: string; fieldNames?: string[] }>>({});

  const create = useMutation({
    mutationFn: () => postCredential({ data: { companyId, name, provider, kind, fields: { [fieldName]: fieldValue } } }),
    onSuccess: async () => {
      setOpen(false);
      setName("");
      setProvider("");
      setFieldValue("");
      await qc.invalidateQueries({ queryKey: ["credentials"] });
    },
  });
  const del = useMutation({
    mutationFn: (id: string) => postCredentialDelete({ data: { id } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["credentials"] }),
  });
  const test = useMutation({
    mutationFn: (id: string) => postCredentialTest({ data: { id } }),
    onSuccess: (result, id) => setTestResults((r) => ({ ...r, [id]: result })),
  });

  return (
    <ContentLayout
      header={
        <Header variant="h1" description="Real AES-sealed credential vault — secrets are encrypted at rest, never returned to the client." actions={<Button variant="primary" disabled={!companies.data?.length} onClick={() => setOpen(true)}>Add credential</Button>}>
          Credentials
        </Header>
      }
    >
      <Table
        columnDefinitions={[
          { id: "name", header: "Name", cell: (c) => c.name },
          { id: "provider", header: "Provider", cell: (c) => c.provider },
          { id: "kind", header: "Kind", cell: (c) => c.kind },
          { id: "last4", header: "Last 4", cell: (c) => c.last4 },
          { id: "lastUsed", header: "Last used", cell: (c) => c.lastUsedAt ?? "never" },
          {
            id: "actions",
            header: "Actions",
            cell: (c) => (
              <SpaceBetween direction="horizontal" size="xs">
                <Button loading={test.isPending && test.variables === c.id} onClick={() => test.mutate(c.id)}>Test</Button>
                {testResults[c.id] ? <StatusIndicator type={testResults[c.id].ok ? "success" : "error"}>{testResults[c.id].ok ? "OK" : testResults[c.id].reason}</StatusIndicator> : null}
                <Button loading={del.isPending && del.variables === c.id} onClick={() => del.mutate(c.id)}>Delete</Button>
              </SpaceBetween>
            ),
          },
        ]}
        items={creds.data ?? []}
        loading={creds.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No credentials stored yet.</Box>}
      />

      <Modal visible={open} onDismiss={() => setOpen(false)} header="Add credential" footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={create.isPending} disabled={!companyId || !name || !provider || !fieldValue} onClick={() => create.mutate()}>Add</Button>
          </SpaceBetween>
        </Box>
      }>
        <SpaceBetween size="m">
          <FormField label="Company">
            <Select
              selectedOption={companyId ? { value: companyId, label: companies.data?.find((c) => c.id === companyId)?.name ?? companyId } : null}
              onChange={(e) => setCompanyId(e.detail.selectedOption.value ?? "")}
              options={(companies.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
              placeholder="Select company"
            />
          </FormField>
          <FormField label="Name">
            <Input value={name} onChange={(e) => setName(e.detail.value)} />
          </FormField>
          <FormField label="Provider" description="e.g. deepseek, gemini, github, aws">
            <Input value={provider} onChange={(e) => setProvider(e.detail.value)} />
          </FormField>
          <FormField label="Kind">
            <Input value={kind} onChange={(e) => setKind(e.detail.value)} />
          </FormField>
          <FormField label="Field name">
            <Input value={fieldName} onChange={(e) => setFieldName(e.detail.value)} />
          </FormField>
          <FormField label="Secret value">
            <Input type="password" value={fieldValue} onChange={(e) => setFieldValue(e.detail.value)} />
          </FormField>
          {create.isError ? <Box color="text-status-error">Failed to save credential.</Box> : null}
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
