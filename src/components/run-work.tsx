import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Box, Button, Checkbox, ColumnLayout, Container, ExpandableSection, FormField, Header, Input, KeyValuePairs, SpaceBetween, StatusIndicator, Table, Textarea } from "@cloudscape-design/components";
import type { AgentRun } from "@/lib/os/domain/runtime-types";
import { getPatch, getPublicationStatus, getRunWork, postDeliverPatch, postMergePatch, postPatchDecision, postPublishPatch, postResumeAgentRun, postRunMessage } from "@/lib/os/fns";

/** What an autonomous run is doing, and the ways to steer it. */

type Work = NonNullable<Awaited<ReturnType<typeof getRunWork>>>;
const dollars = (micro: number) => `$${(micro / 1e6).toFixed(micro < 10_000 ? 4 : 2)}`;
const PLAN_STATUS = { pending: "pending", in_progress: "in-progress", done: "success", dropped: "stopped" } as const;
const TASK_STATUS = { PENDING: "pending", RUNNING: "in-progress", DONE: "success", FAILED: "error", REPLACED: "stopped", CANCELLED: "stopped" } as const;
const VERIFICATION = { passed: "The runtime ran the repository's checks and all passed.", nothing_changed: "No files were changed.", no_checks_configured: "Not verified: no checks are set up for this repository." };

export function RunWork({ run }: { run: AgentRun }) {
  const work = useQuery({ queryKey: ["run-work", run.id], queryFn: () => getRunWork({ data: { id: run.id } }), refetchInterval: ["COMPLETED", "FAILED", "CANCELLED"].includes(run.state) ? false : 1500 });
  if (work.isError) return <Alert type="error">This run's work could not be loaded.</Alert>;
  if (!work.data) return null;
  const w = work.data;
  return (
    <SpaceBetween size="l">
      <Steering run={run} work={w} />
      <Container header={<Header variant="h2">Objective</Header>}>
        <SpaceBetween size="m">
          <Box variant="p"><span style={{ whiteSpace: "pre-wrap" }}>{w.session.objective}</span></Box>
          {w.session.acceptance ? <Box color="text-body-secondary"><span style={{ whiteSpace: "pre-wrap" }}>Done when: {w.session.acceptance}</span></Box> : null}
          {w.session.missionRunId !== run.id ? <Box>Part of <Link to="/runs/$runId" params={{ runId: w.session.missionRunId }}>a mission</Link></Box> : null}
          {w.session.plan.map((s, i) => <StatusIndicator key={i} type={PLAN_STATUS[s.status]}>{s.step}</StatusIndicator>)}
        </SpaceBetween>
      </Container>
      {w.session.result ? (
        <Container header={<Header variant="h2">Result</Header>}>
          <SpaceBetween size="s">
            <StatusIndicator type={w.session.result.verification.state === "no_checks_configured" ? "warning" : "success"}>{VERIFICATION[w.session.result.verification.state]}</StatusIndicator>
            {w.session.result.verification.review ? <StatusIndicator type="success">Approved by {w.session.result.verification.review.reviewers.join(", ")}, as required: {w.session.result.verification.review.reasons.join("; ")}</StatusIndicator> : null}
            <span style={{ whiteSpace: "pre-wrap" }}>{w.session.result.summary}</span>
          </SpaceBetween>
        </Container>
      ) : null}
      {w.tasks.length ? <Team runId={run.id} tasks={w.tasks} /> : null}
      {w.patches.length ? <Changes runId={run.id} patches={w.patches} /> : null}
      <Conversation work={w} />
      <Usage work={w} />
    </SpaceBetween>
  );
}

function Steering({ run, work }: { run: AgentRun; work: Work }) {
  const qc = useQueryClient();
  const [message, setMessage] = useState("");
  const [budget, setBudget] = useState("");
  const refresh = async () => {
    setMessage("");
    await Promise.all([qc.invalidateQueries({ queryKey: ["agent-run", run.id] }), qc.invalidateQueries({ queryKey: ["run-work", run.id] })]);
  };
  const extra = Math.round(Number(budget) * 1e6);
  // More money alone does not help a run that is out of calls or time, so all limits grow alike.
  const raised = (now: Work["session"]["limits"]) => {
    const factor = (now.costMicroUsd + extra) / now.costMicroUsd;
    return { costMicroUsd: now.costMicroUsd + extra, modelCalls: Math.ceil(now.modelCalls * factor), toolCalls: Math.ceil(now.toolCalls * factor), tokens: Math.ceil(now.tokens * factor), activeMinutes: now.activeMinutes * factor };
  };
  const resume = useMutation({
    mutationFn: () => postResumeAgentRun({ data: { runId: run.id, message: message.trim() || undefined, ...(extra > 0 ? { limits: raised(work.session.limits), missionLimits: raised(work.session.missionLimits) } : {}) } }),
    onSuccess: refresh,
  });
  const send = useMutation({ mutationFn: () => postRunMessage({ data: { runId: run.id, content: message.trim() } }), onSuccess: refresh });
  const parked = run.state === "PAUSED" || (run.state === "BLOCKED" && run.blockedReason !== "SKILL_CONFLICT");
  const ended = ["COMPLETED", "FAILED", "CANCELLED"].includes(run.state);

  return (
    <Container header={<Header variant="h2" description={work.live?.tools.length ? `Running ${run.currentAction}` : undefined}>Now</Header>}>
      <SpaceBetween size="m">
        {run.state === "WAITING_FOR_APPROVAL" ? <Alert type="warning" action={<Link to="/approvals">Decide</Link>}>The agent waits for your approval.</Alert> : null}
        {run.state === "BLOCKED" ? <Alert type="warning" header={run.blockedReason ?? undefined}><span style={{ whiteSpace: "pre-wrap" }}>{run.blockedDetail}</span></Alert> : null}
        {run.state === "FAILED" ? <Alert type="error" header={run.failureReason ?? undefined}><span style={{ whiteSpace: "pre-wrap" }}>{run.failureDetail}</span></Alert> : null}
        {run.state === "PAUSED" ? <Alert type="info">{run.metadata.controlMode === "human" ? "A person has taken over. The agent does nothing until you resume it." : "Paused."}</Alert> : null}
        <div aria-live="polite">
          <StatusIndicator type={ended ? "stopped" : parked || run.state === "WAITING_FOR_APPROVAL" ? "pending" : "in-progress"}>{work.session.waiting ? "Waiting for the team" : ended ? run.state : `${run.state}: ${run.currentAction}`}</StatusIndicator>
        </div>
        {work.live?.text ? <Box variant="pre">{work.live.text.slice(-2000)}</Box> : null}
        {ended ? null : (
          <>
            <FormField label="Message to the agent" description="It reads this before its next step.">
              <Textarea value={message} rows={2} onChange={(e) => setMessage(e.detail.value)} />
            </FormField>
            {parked ? (
              <FormField label="Extra budget in US dollars" description="Optional. Raises this run's and the mission's limits.">
                <Input type="number" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.detail.value)} />
              </FormField>
            ) : null}
            <SpaceBetween direction="horizontal" size="xs">
              {parked ? <Button variant="primary" loading={resume.isPending} onClick={() => resume.mutate()}>Resume</Button> : <Button loading={send.isPending} disabled={!message.trim()} onClick={() => send.mutate()}>Send</Button>}
            </SpaceBetween>
            {resume.data?.resumed === false ? <Box color="text-status-error">Not resumed: the run is {resume.data.state}. Try again in a moment.</Box> : null}
            {resume.isError || send.isError ? <Box color="text-status-error">{((resume.error ?? send.error) as Error).message}</Box> : null}
          </>
        )}
      </SpaceBetween>
    </Container>
  );
}

function Team({ runId, tasks }: { runId: string; tasks: Work["tasks"] }) {
  const [closed, setClosed] = useState<string[]>([]);
  const below = (id: string | null) => (id ? tasks.filter((t) => t.coordinatorRunId === id) : []);
  const counted = tasks.filter((t) => t.state !== "REPLACED" && t.state !== "CANCELLED");
  return (
    <Table
      header={<Header variant="h2" counter={`(${counted.filter((t) => t.state === "DONE").length} of ${counted.length} done)`}>Team</Header>}
      columnDefinitions={[
        { id: "title", header: "Task", cell: (t) => (t.runId ? <Link to="/runs/$runId" params={{ runId: t.runId }}>{t.title}</Link> : t.title) },
        { id: "agent", header: "Agent", cell: (t) => t.agent },
        { id: "state", header: "State", cell: (t) => <StatusIndicator type={TASK_STATUS[t.state]}>{t.state}</StatusIndicator> },
        { id: "now", header: "Now", cell: (t) => (t.state === "RUNNING" ? `${t.runState}: ${t.action}` : t.state === "PENDING" && t.dependsOn.length ? "Waits for other tasks" : "—") },
        { id: "cost", header: "Cost, with its parts", cell: (t) => `${dollars(t.costMicroUsd)}${t.budgetMicroUsd === null ? "" : ` of ${dollars(t.budgetMicroUsd)}`}` },
        { id: "report", header: "Report", cell: (t) => (t.summary ? <ExpandableSection headerText={t.summary.split("\n")[0].slice(0, 80)}><span style={{ whiteSpace: "pre-wrap" }}>{t.summary}</span></ExpandableSection> : "—") },
      ]}
      items={below(runId)}
      trackBy="id"
      expandableRows={{
        getItemChildren: (t) => below(t.runId),
        isItemExpandable: (t) => below(t.runId).length > 0,
        expandedItems: tasks.filter((t) => !closed.includes(t.id)),
        onExpandableItemToggle: ({ detail: { item, expanded } }) => setClosed((now) => (expanded ? now.filter((id) => id !== item.id) : [...now, item.id])),
      }}
    />
  );
}

function Changes({ runId, patches }: { runId: string; patches: Work["patches"] }) {
  const qc = useQueryClient();
  const newest = patches[0];
  const patch = useQuery({ queryKey: ["patch", newest.id], queryFn: () => getPatch({ data: { id: newest.id } }) });
  const [findings, setFindings] = useState("");
  const decide = useMutation({
    mutationFn: (approve: boolean) => postPatchDecision({ data: { patchId: newest.id, sha256: patch.data!.patch.patchSha256, approve, findings } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["run-work", runId] }),
  });
  const deliver = useMutation({
    mutationFn: () => postDeliverPatch({ data: { patchId: newest.id, sha256: patch.data!.patch.patchSha256 } }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["patch", newest.id] }),
  });
  const delivery = patch.data?.delivery;
  const save = () => {
    const url = URL.createObjectURL(new Blob([patch.data!.body], { type: "text/x-diff" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${newest.id}.patch` });
    a.click();
    URL.revokeObjectURL(url);
  };
  const open = newest.status === "PROPOSED" || newest.status === "UNDER_REVIEW";
  return (
    <Container
      header={
        <Header variant="h2" description={`${newest.files.length} files, ${newest.status}, sha256 ${newest.patchSha256.slice(0, 12)}. Nothing leaves this machine unless a person publishes it.`} actions={<Button iconName="download" disabled={!patch.data} onClick={save}>Download patch</Button>}>
          Changes
        </Header>
      }
    >
      <SpaceBetween size="m">
        <ExpandableSection headerText="Show the diff">
          <div style={{ maxHeight: 500, overflow: "auto" }}>
            <pre style={{ margin: 0 }}>
              {patch.data?.body.split("\n").map((line, i) => <span key={i} style={{ display: "block", minHeight: "1em", background: line.startsWith("+") ? "rgba(0,160,80,.15)" : line.startsWith("-") ? "rgba(220,40,40,.15)" : undefined }}>{line}</span>)}
            </pre>
          </div>
        </ExpandableSection>
        {newest.reviews.map((r) => <Box key={r.id}><StatusIndicator type={r.verdict === "APPROVED" ? "success" : "error"}>{r.verdict} by {r.reviewer}</StatusIndicator><div style={{ whiteSpace: "pre-wrap" }}>{r.findings}</div></Box>)}
        {newest.status === "APPROVED" && delivery?.state !== "DONE" ? <Button disabled={!patch.data} loading={deliver.isPending} onClick={() => deliver.mutate()}>Create branch</Button> : null}
        {deliver.isError ? <Box color="text-status-error">{(deliver.error as Error).message}</Box> : null}
        {delivery?.state === "DONE" ? (
          <SpaceBetween size="xs">
            <StatusIndicator type="success">Commit {delivery.commit!.slice(0, 12)} on the local branch {delivery.branch}</StatusIndicator>
            {delivery.staleHead ? <StatusIndicator type="warning">{delivery.conflict ? `The repository has moved on and the change no longer fits: ${delivery.conflict}` : "The repository has moved on. The change still fits, but the checks ran on the older state."}</StatusIndicator> : null}
            <ExpandableSection headerText="Text of the pull request"><Box variant="pre">{`${delivery.title}\n\n${delivery.body}`}</Box></ExpandableSection>
            <Publishing patchId={newest.id} commit={delivery.commit!} approved={newest.status === "APPROVED"} publication={patch.data!.publication} workflows={newest.files.some((f) => /^\.github\/(workflows|actions)\//i.test(f.path))} />
          </SpaceBetween>
        ) : null}
        {open ? (
          <SpaceBetween size="xs">
            <FormField label="Your review"><Textarea rows={2} value={findings} onChange={(e) => setFindings(e.detail.value)} /></FormField>
            <SpaceBetween direction="horizontal" size="xs">
              <Button disabled={!patch.data} loading={decide.isPending} onClick={() => decide.mutate(false)}>Reject patch</Button>
              <Button disabled={!patch.data} loading={decide.isPending} onClick={() => decide.mutate(true)}>Approve patch</Button>
            </SpaceBetween>
            {decide.isError ? <Box color="text-status-error">{(decide.error as Error).message}</Box> : null}
          </SpaceBetween>
        ) : null}
      </SpaceBetween>
    </Container>
  );
}

type PublicationView = Awaited<ReturnType<typeof getPatch>>["publication"];

/** Publishing and merging are decisions of their own, after the approval. */
function Publishing({ patchId, commit, approved, publication, workflows }: { patchId: string; commit: string; approved: boolean; publication: PublicationView; workflows: boolean }) {
  const qc = useQueryClient();
  const [accepted, setAccepted] = useState<string[]>([]);
  const [automation, setAutomation] = useState(false);
  const opened = publication?.number != null;
  const status = useQuery({ queryKey: ["publication", patchId], queryFn: () => getPublicationStatus({ data: { id: patchId } }), enabled: approved && opened && publication.state !== "MERGED", refetchInterval: 30_000 });
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["patch", patchId] });
    await qc.invalidateQueries({ queryKey: ["publication", patchId] });
  };
  const publish = useMutation({ mutationFn: () => postPublishPatch({ data: { patchId, commit, automation } }), onSettled: refresh });
  const merge = useMutation({ mutationFn: () => postMergePatch({ data: { patchId, accept: accepted } }), onSettled: refresh });
  const now = status.data?.publication ?? publication;
  const error = publish.error ?? merge.error ?? status.error;
  const warnings = status.data?.warnings ?? [];
  return (
    <SpaceBetween size="xs">
      {now?.url ? (
        <Box>
          <a href={now.url} target="_blank" rel="noreferrer">{now.remote} pull request {now.number}</a> into {now.baseBranch}: {now.state.toLowerCase()}{now.mergeCommit ? ` as ${now.mergeCommit.slice(0, 12)}` : ""}
        </Box>
      ) : null}
      {status.data?.checks.map((c, i) => <StatusIndicator key={i} type={c.state === "passed" ? "success" : c.state === "failed" ? "error" : "in-progress"}>{c.name}</StatusIndicator>)}
      {status.data?.blockers.map((b) => <StatusIndicator key={b} type="stopped">{b}</StatusIndicator>)}
      {warnings.map((w) => <Checkbox key={w} checked={accepted.includes(w)} onChange={(e) => setAccepted(e.detail.checked ? [...accepted, w] : accepted.filter((a) => a !== w))}>{w} Merge in spite of this.</Checkbox>)}
      {approved && !opened ? (
        <>
          {workflows ? <Checkbox checked={automation} onChange={(e) => setAutomation(e.detail.checked)}>This changes workflows, which can run with the repository's secrets as soon as it is published. I have read them.</Checkbox> : null}
          <Button disabled={workflows && !automation} loading={publish.isPending} onClick={() => publish.mutate()}>{publication ? "Go on publishing" : "Publish and open a pull request"}</Button>
        </>
      ) : null}
      {status.data && now?.state !== "MERGED" && now?.state !== "CLOSED" ? <Button disabled={status.data.blockers.length > 0 || warnings.some((w) => !accepted.includes(w))} loading={merge.isPending} onClick={() => merge.mutate()}>Merge the pull request</Button> : null}
      {error ?? publication?.problem ? <Box color="text-status-error">{(error as Error | null)?.message ?? publication?.problem}</Box> : null}
    </SpaceBetween>
  );
}

function Conversation({ work }: { work: Work }) {
  return (
    <ExpandableSection variant="container" headerText="Conversation" headerCounter={`(${work.conversation.length})`}>
      <SpaceBetween size="s">
        {work.session.forgotten ? <Box color="text-body-secondary">The conversation was deleted after the time set by the operator. Results, changes, decisions and costs are kept.</Box> : null}
        {work.conversation.map((m) => (
          <div key={m.seq}>
            {m.role === "tool" ? (
              <ExpandableSection headerText={`Result: ${m.content.split("\n")[0].slice(0, 100)}`}><Box variant="pre">{m.content}</Box></ExpandableSection>
            ) : (
              <>
                <Box variant="awsui-key-label">{m.role === "assistant" ? "Agent" : "To the agent"}</Box>
                {m.content ? <div style={{ whiteSpace: "pre-wrap" }}>{m.content}</div> : null}
                {m.toolCalls?.map((c) => <Box key={c.id} variant="code">{c.name}({c.arguments.length > 300 ? `${c.arguments.slice(0, 300)}…` : c.arguments})<br /></Box>)}
              </>
            )}
          </div>
        ))}
      </SpaceBetween>
    </ExpandableSection>
  );
}

function Usage({ work }: { work: Work }) {
  const pairs = (title: string, u: Work["usage"], l: Work["session"]["limits"]) => (
    <SpaceBetween size="xs">
      <Box variant="h3">{title}</Box>
      <KeyValuePairs
        columns={2}
        items={[
          { label: "Cost", value: `${dollars(u.costMicroUsd)} of ${dollars(l.costMicroUsd)}` },
          { label: "Model calls", value: `${u.modelCalls} of ${l.modelCalls}` },
          { label: "Tokens", value: `${(u.inputTokens + u.outputTokens).toLocaleString()} of ${l.tokens.toLocaleString()} (${u.cachedTokens.toLocaleString()} cached)` },
          { label: "Tool calls", value: `${u.toolCalls} of ${l.toolCalls}` },
          { label: "Active time", value: `${(u.activeMs / 60_000).toFixed(1)} of ${Math.round(l.activeMinutes)} min` },
        ]}
      />
    </SpaceBetween>
  );
  return (
    <Container header={<Header variant="h2" description={work.models.map((m) => `${m.model} ${m.outcome} ×${m.calls}`).join(", ")}>Usage</Header>}>
      <ColumnLayout columns={2}>
        {pairs("This run", work.usage, work.session.limits)}
        {pairs("Whole mission", work.missionUsage, work.session.missionLimits)}
      </ColumnLayout>
    </Container>
  );
}
