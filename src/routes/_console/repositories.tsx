import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Box, Button, Container, ExpandableSection, ContentLayout, Form, FormField, Header, Input, Select, SpaceBetween, Table } from "@cloudscape-design/components";
import { getCompanies, getKnowledge, getRepositories, postKnowledgeDecision, postRepository, postRepositoryCommand } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/repositories")({ component: RepositoriesPage });

const TOOLS = ["test.run", "lint.run", "build.run"].map((value) => ({ value, label: value }));

function RepositoriesPage() {
  const qc = useQueryClient();
  const repositories = useQuery({ queryKey: ["repositories"], queryFn: () => getRepositories({ data: {} }) });
  const companies = useQuery({ queryKey: ["companies"], queryFn: () => getCompanies() });
  const [link, setLink] = useState({ companyId: "", name: "", workspaceId: "" });
  const [command, setCommand] = useState({ repositoryId: "", toolId: "test.run", words: "" });
  const refresh = () => qc.invalidateQueries({ queryKey: ["repositories"] });
  const add = useMutation({ mutationFn: () => postRepository({ data: link }), onSuccess: refresh });
  const set = useMutation({
    mutationFn: () => {
      const [program, ...args] = command.words.trim().split(/\s+/);
      return postRepositoryCommand({ data: { repositoryId: command.repositoryId, toolId: command.toolId as "test.run", program, args } });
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
            { id: "commands", header: "Checks", cell: (r) => r.commands.map((c) => <div key={c.toolId}>{c.toolId}: <Box variant="code">{c.command}</Box></div>) },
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
              </SpaceBetween>
            </Form>
          </form>
        </Container>
      </SpaceBetween>
    </ContentLayout>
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
