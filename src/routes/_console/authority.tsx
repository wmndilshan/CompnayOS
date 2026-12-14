import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, Table, Box, Button, Modal, SpaceBetween, FormField, Select, Input } from "@cloudscape-design/components";
import { getAuthorityPolicies, postAuthorityPolicy, getOrgActors, getCompanies } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/authority")({ component: AuthorityPage });

const LEVELS = ["company", "department", "team", "role", "actor"] as const;
const ACTIONS = [
  "TASK_ASSIGN",
  "TASK_DELEGATE",
  "MESSAGE_SEND",
  "COMMAND_SEND",
  "ESCALATE",
  "APPROVAL_REQUEST",
  "APPROVAL_DECIDE",
  "POLICY_PROPOSE",
  "WORKFLOW_START",
  "AGENT_PAUSE",
  "AGENT_CANCEL",
  "AGENT_TAKEOVER",
] as const;

function AuthorityPage() {
  const qc = useQueryClient();
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [companyId, setCompanyId] = useState<string | null>(null);
  const activeCompanyId = companyId ?? companies.data?.[0]?.id ?? null;

  const policies = useQuery({
    queryKey: ["authority-policies", activeCompanyId],
    queryFn: () => getAuthorityPolicies({ data: { companyId: activeCompanyId! } }),
    enabled: Boolean(activeCompanyId),
  });
  const actors = useQuery({
    queryKey: ["org-actors", activeCompanyId],
    queryFn: () => getOrgActors({ data: { companyId: activeCompanyId! } }),
    enabled: Boolean(activeCompanyId),
  });

  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<(typeof LEVELS)[number]>("company");
  const [scopeId, setScopeId] = useState("");
  const [action, setAction] = useState<(typeof ACTIONS)[number]>("TASK_ASSIGN");
  const [effect, setEffect] = useState<"allow" | "deny">("allow");

  const create = useMutation({
    mutationFn: () => postAuthorityPolicy({ data: { companyId: activeCompanyId!, level, scopeId, action, effect } }),
    onSuccess: async () => {
      setOpen(false);
      setScopeId("");
      await qc.invalidateQueries({ queryKey: ["authority-policies", activeCompanyId] });
    },
  });

  const rows = (policies.data ?? []).flatMap((p) => p.grants.map((g) => ({ level: p.level, scopeId: p.scopeId, action: g.action, effect: g.effect, scope: g.scope?.join(", ") ?? "—" })));

  return (
    <ContentLayout
      header={
        <Header
          variant="h1"
          description="Real AuthorityPolicy rows — DENY-wins inheritance walks company → department → team → role → actor."
          actions={
            <SpaceBetween direction="horizontal" size="xs">
              <Select
                selectedOption={activeCompanyId ? { value: activeCompanyId, label: companies.data?.find((c) => c.id === activeCompanyId)?.name ?? activeCompanyId } : null}
                onChange={(e) => setCompanyId(e.detail.selectedOption.value ?? null)}
                options={(companies.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
                placeholder="Select company"
              />
              <Button variant="primary" disabled={!activeCompanyId} onClick={() => setOpen(true)}>
                Add grant
              </Button>
            </SpaceBetween>
          }
        >
          Authority policies
        </Header>
      }
    >
      <Table
        columnDefinitions={[
          { id: "level", header: "Level", cell: (r) => r.level },
          { id: "scopeId", header: "Scope id", cell: (r) => r.scopeId },
          { id: "action", header: "Action", cell: (r) => r.action },
          { id: "effect", header: "Effect", cell: (r) => r.effect },
          { id: "scope", header: "Relationship scope", cell: (r) => r.scope },
        ]}
        items={rows}
        loading={policies.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">{activeCompanyId ? "No authority policies yet." : "Select a company to view its policies."}</Box>}
      />

      <Modal visible={open} onDismiss={() => setOpen(false)} header="Add authority grant" footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={create.isPending} disabled={!scopeId} onClick={() => create.mutate()}>Add</Button>
          </SpaceBetween>
        </Box>
      }>
        <SpaceBetween size="m">
          <FormField label="Level">
            <Select
              selectedOption={{ value: level, label: level }}
              onChange={(e) => setLevel(e.detail.selectedOption.value as (typeof LEVELS)[number])}
              options={LEVELS.map((l) => ({ value: l, label: l }))}
            />
          </FormField>
          <FormField label="Scope id" description="companyId / departmentId / teamId / role name / actorId, matching the level above.">
            <Input value={scopeId} onChange={(e) => setScopeId(e.detail.value)} />
          </FormField>
          {actors.data?.length ? (
            <Box color="text-body-secondary" fontSize="body-s">
              Known actors: {actors.data.map((a) => `${a.name} (${a.id})`).join(", ")}
            </Box>
          ) : null}
          <FormField label="Action">
            <Select
              selectedOption={{ value: action, label: action }}
              onChange={(e) => setAction(e.detail.selectedOption.value as (typeof ACTIONS)[number])}
              options={ACTIONS.map((a) => ({ value: a, label: a }))}
            />
          </FormField>
          <FormField label="Effect">
            <Select
              selectedOption={{ value: effect, label: effect }}
              onChange={(e) => setEffect(e.detail.selectedOption.value as "allow" | "deny")}
              options={[{ value: "allow", label: "allow" }, { value: "deny", label: "deny" }]}
            />
          </FormField>
          {create.isError ? <Box color="text-status-error">Failed to add grant.</Box> : null}
        </SpaceBetween>
      </Modal>
    </ContentLayout>
  );
}
