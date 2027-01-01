import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Box, Button, Checkbox, Container, ExpandableSection, ContentLayout, Form, FormField, Header, Input, Select, SpaceBetween, Table, Textarea } from "@cloudscape-design/components";
import { getCompanies, getCredentials, getKnowledge, getRepositories, postKnowledgeDecision, postRepository, postRepositoryCommand, postRepositoryRemote, postRepositoryRules } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/repositories")({ component: RepositoriesPage });

const TOOLS = ["test.run", "lint.run", "build.run"].map((value) => ({ value, label: value }));

function RepositoriesPage() {
  const qc = useQueryClient();
  const repositories = useQuery({ queryKey: ["repositories"], queryFn: () => getRepositories({ data: {} }) });
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [link, setLink] = useState({ companyId: "", name: "", workspaceId: "" });
  const [command, setCommand] = useState({ repositoryId: "", toolId: "test.run", words: "", postgres: false, redis: false, own: "" });
  const refresh = () => qc.invalidateQueries({ queryKey: ["repositories"] });
  const add = useMutation({ mutationFn: () => postRepository({ data: link }), onSuccess: refresh });
  const set = useMutation({
    mutationFn: () => {
      const [program, ...args] = command.words.trim().split(/\s+/);
      const own = command.own.trim() ? JSON.parse(command.own) : [];
      return postRepositoryCommand({ data: { repositoryId: command.repositoryId, toolId: command.toolId as "test.run", program, args, services: [...(command.postgres ? (["postgres"] as const) : []), ...(command.redis ? (["redis"] as const) : []), ...own] } });
    },
    onSuccess: refresh,
  });
  const companyOptions = (companies.data ?? []).map((c) => ({ value: c.id, label: c.name }));
  const repositoryOptions = (repositories.data ?? []).map((r) => ({ value: r.id, label: r.name }));
  const pick = (options: { value: string; label: string }[], value: string) => options.find((o) => o.value === value) ?? null;

  return (
    <ContentLayout header={<Header variant="h1" description="The code agents may work on, each run in a copy of its own.">Repositories</Header>}>
      <SpaceBetween size="l">
        <Table
          columnDefinitions={[
            { id: "name", header: "Name", cell: (r) => r.name },
            { id: "workspace", header: "Worker workspace", cell: (r) => r.workspaceId ?? "not linked" },
            { id: "publishing", header: "Published at", cell: (r) => (r.publishing ? `${r.publishing.remote}, ${r.publishing.baseBranch}${r.publishing.allowMerge ? ", merging on" : ""}` : "nowhere") },
            { id: "rules", header: "Also allowed", cell: (r) => <Rules repository={r} onSaved={refresh} /> },
            { id: "commands", header: "Checks", cell: (r) => r.commands.map((c) => <div key={c.toolId}>{c.toolId}: <Box variant="code">{c.command}</Box>{c.services.length ? ` with ${c.services.map((x) => (typeof x === "string" ? x : x.name)).join(", ")}` : ""}</div>) },
          ]}
          items={repositories.data ?? []}
          loading={repositories.isLoading}
          empty={<Box textAlign="center" color="text-body-secondary">No repositories yet.</Box>}
        />
        {(repositories.data ?? []).map((r) => <Knowledge key={r.id} repository={r} />)}
        <Container header={<Header variant="h2" description="The workspace must be registered with the worker in EXECUTION_RUNTIME_WORKSPACES.">Link a repository</Header>}>
          <form onSubmit={(e) => (e.preventDefault(), add.mutate())}>
            <Form actions={<Button formAction="submit" loading={add.isPending} disabled={!link.companyId || !link.name || !link.workspaceId}>Link</Button>} errorText={add.isError ? (add.error as Error).message : undefined}>
              <SpaceBetween size="m">
                <FormField label="Company"><Select selectedOption={pick(companyOptions, link.companyId)} options={companyOptions} onChange={(e) => setLink({ ...link, companyId: e.detail.selectedOption.value! })} /></FormField>
                <FormField label="Name"><Input value={link.name} onChange={(e) => setLink({ ...link, name: e.detail.value })} /></FormField>
                <FormField label="Worker workspace id"><Input value={link.workspaceId} onChange={(e) => setLink({ ...link, workspaceId: e.detail.value })} /></FormField>
              </SpaceBetween>
            </Form>
          </form>
        </Container>
        <Container header={<Header variant="h2" description="The runtime runs these itself before it accepts an agent's work. Agents cannot change them.">Set a check</Header>}>
          <form onSubmit={(e) => (e.preventDefault(), set.mutate())}>
            <Form actions={<Button formAction="submit" loading={set.isPending} disabled={!command.repositoryId || !command.words.trim()}>Save</Button>} errorText={set.isError ? (set.error as Error).message : undefined}>
              <SpaceBetween size="m">
                <FormField label="Repository"><Select selectedOption={pick(repositoryOptions, command.repositoryId)} options={repositoryOptions} onChange={(e) => setCommand({ ...command, repositoryId: e.detail.selectedOption.value! })} /></FormField>
                <FormField label="Tool"><Select selectedOption={pick(TOOLS, command.toolId)} options={TOOLS} onChange={(e) => setCommand({ ...command, toolId: e.detail.selectedOption.value! })} /></FormField>
                <FormField label="Command" description="A program and its arguments, separated by spaces. No shell runs it."><Input value={command.words} onChange={(e) => setCommand({ ...command, words: e.detail.value })} placeholder="npm test" /></FormField>
                <Checkbox checked={command.postgres} onChange={(e) => setCommand({ ...command, postgres: e.detail.checked })} description="Empty, only for this check, and gone with it. Its address is in DATABASE_URL and in the PG variables.">Give it a temporary PostgreSQL</Checkbox>
                <Checkbox checked={command.redis} onChange={(e) => setCommand({ ...command, redis: e.detail.checked })} description="Likewise. Its address is in REDIS_URL.">Give it a temporary Redis</Checkbox>
                <FormField label="Programs to start first" description="Optional. A JSON list, started in this order in the sandbox of the check. One with a port counts as started when it listens there; the check finds it in <NAME>_URL."><Textarea rows={3} value={command.own} placeholder={'[{ "name": "api", "program": "node", "args": ["server.js"], "port": 4000 }]'} onChange={(e) => setCommand({ ...command, own: e.detail.value })} /></FormField>
              </SpaceBetween>
            </Form>
          </form>
        </Container>
        <Publishing repositories={repositories.data ?? []} onSaved={refresh} />
      </SpaceBetween>
    </ContentLayout>
  );
}

/** What is allowed beyond the checks. All of it happens in the sandbox. */
function Rules({ repository: { id, name, rules }, onSaved }: { repository: { id: string; name: string; rules: { agentTerminals: boolean; installs: boolean; installScripts: boolean } }; onSaved: () => void }) {
  const save = useMutation({ mutationFn: (change: Partial<typeof rules>) => postRepositoryRules({ data: { repositoryId: id, ...rules, ...change } }), onSuccess: onSaved });
  const box = (key: keyof typeof rules, text: string, description: string, disabled = false) => <Checkbox checked={rules[key]} disabled={disabled || save.isPending} ariaLabel={`${text}, ${name}`} description={description} onChange={(e) => save.mutate({ [key]: e.detail.checked })}>{text}</Checkbox>;
  return (
    <SpaceBetween size="xxs">
      {box("agentTerminals", "Terminals for agents", "An agent can then read everything that is committed here, also secrets.")}
      {box("installs", "Installing packages", "From the registries that the worker allows, as the lock file names them.")}
      {box("installScripts", "Their install scripts", "Code of the packages runs, without a network.", !rules.installs)}
      {save.isError ? <Box color="text-status-error">{(save.error as Error).message}</Box> : null}
    </SpaceBetween>
  );
}

function Publishing({ repositories, onSaved }: { repositories: { id: string; companyId: string; name: string }[]; onSaved: () => void }) {
  const credentials = useQuery({ queryKey: ["credentials"], queryFn: () => getCredentials({ data: {} }), retry: false });
  const [form, setForm] = useState({ repositoryId: "", remote: "", baseBranch: "main", credentialId: "", allowMerge: false });
  const save = useMutation({ mutationFn: () => postRepositoryRemote({ data: form }), onSuccess: onSaved });
  const companyId = repositories.find((r) => r.id === form.repositoryId)?.companyId;
  const repositoryOptions = repositories.map((r) => ({ value: r.id, label: r.name }));
  const credentialOptions = (credentials.data ?? []).filter((c) => c.companyId === companyId && c.provider === "github").map((c) => ({ value: c.id, label: c.name }));
  const pick = (options: { value: string; label: string }[], value: string) => options.find((o) => o.value === value) ?? null;
  return (
    <Container header={<Header variant="h2" description="Approved work goes here as a branch and a pull request, each time a person asks for it. Agents cannot publish.">Set where work is published</Header>}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate())}>
        <Form actions={<Button formAction="submit" loading={save.isPending} disabled={!form.repositoryId || !form.remote || !form.baseBranch || !form.credentialId}>Save</Button>} errorText={save.isError ? (save.error as Error).message : undefined}>
          <SpaceBetween size="m">
            <FormField label="Repository"><Select selectedOption={pick(repositoryOptions, form.repositoryId)} options={repositoryOptions} onChange={(e) => setForm({ ...form, repositoryId: e.detail.selectedOption.value!, credentialId: "" })} /></FormField>
            <FormField label="GitHub repository"><Input value={form.remote} onChange={(e) => setForm({ ...form, remote: e.detail.value })} placeholder="owner/name" /></FormField>
            <FormField label="Target branch"><Input value={form.baseBranch} onChange={(e) => setForm({ ...form, baseBranch: e.detail.value })} /></FormField>
            <FormField label="Credential" description={'A stored credential with the provider "github". A fine-grained token for this one repository needs: contents and pull requests to write, checks and commit statuses to read.'}><Select selectedOption={pick(credentialOptions, form.credentialId)} options={credentialOptions} empty="No github credential in this company" onChange={(e) => setForm({ ...form, credentialId: e.detail.selectedOption.value! })} /></FormField>
            <Checkbox checked={form.allowMerge} onChange={(e) => setForm({ ...form, allowMerge: e.detail.checked })}>People may merge from here, when GitHub's checks and branch rules allow it</Checkbox>
          </SpaceBetween>
        </Form>
      </form>
    </Container>
  );
}

function Knowledge({ repository }: { repository: { id: string; name: string } }) {
  const qc = useQueryClient();
  const key = ["knowledge", repository.id];
  const facts = useQuery({ queryKey: key, queryFn: () => getKnowledge({ data: { id: repository.id } }) });
  const decide = useMutation({ mutationFn: (data: { id: string; from: "PROPOSED" | "CONFIRMED"; to: "CONFIRMED" | "RETIRED" }) => postKnowledgeDecision({ data }), onSuccess: () => qc.invalidateQueries({ queryKey: key }) });
  const open = (facts.data ?? []).filter((k) => k.state !== "RETIRED");
  if (!open.length) return null;
  return (
    <Table
      header={<Header variant="h2" description="Agents propose these. Later runs are told only what you confirm.">Known about {repository.name}</Header>}
      columnDefinitions={[
        { id: "statement", header: "Statement", cell: (k) => <>{k.statement}<ExpandableSection headerText={`Evidence, from ${k.proposedBy}`}><span style={{ whiteSpace: "pre-wrap" }}>{k.evidence}{`\n`}{k.files.map((f) => f.path).join(", ")}</span></ExpandableSection></> },
        { id: "kind", header: "Kind", cell: (k) => k.kind },
        { id: "state", header: "State", cell: (k) => (k.state === "CONFIRMED" ? `Confirmed by ${k.decidedBy}` : "Proposed") },
        {
          id: "decide", header: "Decide", cell: (k) => (
            <SpaceBetween direction="horizontal" size="xs">
              {k.state === "PROPOSED" ? <Button loading={decide.isPending} onClick={() => decide.mutate({ id: k.id, from: "PROPOSED", to: "CONFIRMED" })}>Confirm</Button> : null}
              <Button loading={decide.isPending} onClick={() => decide.mutate({ id: k.id, from: k.state === "PROPOSED" ? "PROPOSED" : "CONFIRMED", to: "RETIRED" })}>{k.state === "PROPOSED" ? "Discard" : "Retire"}</Button>
            </SpaceBetween>
          ),
        },
      ]}
      items={open}
    />
  );
}
