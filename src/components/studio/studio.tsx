import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Box, Button, ButtonDropdown, Container, Form, FormField, Grid, Header, Input, Modal, SegmentedControl, Select, SpaceBetween, StatusIndicator, Table, Tabs, Textarea, TreeView } from "@cloudscape-design/components";
import { getAgentRun, getRunWork, getStudio, getStudioAnswer, getStudioComparison, getStudioDependencies, postPauseAgentRun, postResumeAgentRun, postRunMessage, postStudioCheck, postStudioEdit, postStudioInstall, postStudioRename, postTakeOverAgentRun, postTerminal, postTerminalClose } from "@/lib/os/fns";
import { CodeEditor, Comparison, type Problem } from "./editor";
import { Terminal } from "./terminal";

/** The worktree of one run, as it is now: for reading along while its agent
 *  works, and for working in it while the agent is stopped. */

type Question = Parameters<typeof getStudioAnswer>[0]["data"]["ask"];
type Studio = Awaited<ReturnType<typeof getStudio>>;
interface Place { path: string; line: number; text?: string; name?: string; kind?: string; container?: string | null; certainty?: string }
/** `saved` is what the worktree held when this was read; `hash` names it. The
 *  editor keeps what is typed, and takes `text` from here only for a new `turn`. */
interface OpenFile { hash: string; saved: string; text: string; turn: number; newer?: { hash: string; text: string } }

const ENDED = ["COMPLETED", "FAILED", "CANCELLED"];
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function StudioPage({ runId, path: startPath, line: startLine }: { runId: string; path?: string; line?: number }) {
  const qc = useQueryClient();
  const studio = useQuery({ queryKey: ["studio", runId], queryFn: () => getStudio({ data: { id: runId } }), refetchInterval: 2_000 });
  const ask = async <T,>(question: Question): Promise<T> => JSON.parse(await getStudioAnswer({ data: { id: runId, ask: question } }));
  const s = studio.data;
  const there = Boolean(s?.workspace?.there && !s.problem);

  const [files, setFiles] = useState<Record<string, OpenFile>>({});
  const [tabs, setTabs] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [goTo, setGoTo] = useState<{ line: number } | null>(null);
  const [compare, setCompare] = useState(false);
  const [results, setResults] = useState<{ title: string; places: Place[]; note?: string } | null>(null);
  const [panel, setPanel] = useState("terminals");
  const [notice, setNotice] = useState<{ type: "error" | "success" | "warning"; text: string } | null>(null);
  const [renaming, setRenaming] = useState<{ name: string; line: number } | null>(null);
  const [comment, setComment] = useState<{ path: string; from: number; to: number } | null>(null);
  const [creating, setCreating] = useState(false);

  const open = (path: string, line?: number) => {
    setTabs((t) => (t.includes(path) ? t : [...t, path]));
    setActive(path);
    setCompare(false);
    if (line) setGoTo({ line });
  };
  useEffect(() => { if (startPath) open(startPath, startLine); }, [startPath, startLine]);

  // The open file is read again and again, so that nobody looks at, or writes over, something old.
  const current = useQuery({
    queryKey: ["studio-file", runId, active],
    enabled: there && active !== null,
    refetchInterval: 2_500,
    queryFn: () => ask<{ found: boolean; hash: string; text: string }>({ op: "read", path: active!, whole: true }),
  });
  useEffect(() => {
    const now = current.data;
    if (!active || !now?.found) return;
    setFiles((all) => {
      const file = all[active];
      if (!file || (file.hash !== now.hash && file.text === file.saved)) return { ...all, [active]: { hash: now.hash, saved: now.text, text: now.text, turn: (file?.turn ?? 0) + 1 } };
      if (file.hash === now.hash) return file.newer ? { ...all, [active]: { ...file, newer: undefined } } : all;
      // The same as what is typed here: saved by this page a moment ago.
      if (file.text === now.text) return { ...all, [active]: { ...file, hash: now.hash, saved: now.text, newer: undefined } };
      return { ...all, [active]: { ...file, newer: { hash: now.hash, text: now.text } } };
    });
  }, [current.data, active]);

  const file = active ? files[active] : undefined;
  const dirty = (path: string) => Boolean(files[path] && files[path].text !== files[path].saved);
  const problems = useQuery({
    queryKey: ["studio-problems", runId, active, file?.hash],
    enabled: there && Boolean(active && file && /\.[cm]?[jt]sx?$/.test(active)),
    queryFn: () => ask<{ refused?: string; diagnostics?: Problem[]; unresolvedImports?: number }>({ op: "diagnostics", paths: [active!] }),
  });

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ["studio", runId] }), qc.invalidateQueries({ queryKey: ["studio-file", runId] }), qc.invalidateQueries({ queryKey: ["studio-files", runId] }), qc.invalidateQueries({ queryKey: ["studio-compare", runId] })]);
  const act = async (work: () => Promise<string | null>) => {
    try {
      const said = await work();
      setNotice(said ? { type: "success", text: said } : null);
    } catch (error) {
      setNotice({ type: "error", text: message(error) });
    }
    await refresh();
  };

  const save = useMutation({
    mutationFn: async (path: string) => {
      const sent = files[path];
      const [done] = await postStudioEdit({ data: { id: runId, edits: [{ path, expectHash: sent.hash, text: sent.text }] } });
      // An answer from before this would look like somebody else's change.
      await qc.cancelQueries({ queryKey: ["studio-file", runId, path] });
      qc.setQueryData(["studio-file", runId, path], { found: true, hash: done.hash, text: sent.text });
      setFiles((all) => ({ ...all, [path]: { ...all[path], hash: done.hash!, saved: sent.text, newer: undefined } }));
    },
    onSuccess: async () => (setNotice(null), refresh()),
    onError: async (error) => (setNotice({ type: "error", text: message(error) }), refresh()),
  });
  const saveIfChanged = (path: string) => { if (s?.editable && dirty(path) && !save.isPending) save.mutate(path); };

  const show = (title: string, places: Place[], note?: string) => (setResults({ title, places, note }), setPanel("results"));
  const question = async (what: "definition" | "references" | "implementations", name: string) => {
    try {
      if (what === "definition") {
        const { symbols } = await ask<{ symbols: Place[] }>({ op: "symbols", name });
        const exact = symbols.filter((x) => x.name === name);
        if (exact.length === 1) return open(exact[0].path, exact[0].line);
        return show(`Definitions of ${name}`, exact.length ? exact : symbols);
      }
      const answer = await ask<{ references?: Place[]; implementations?: Place[]; total?: number; basis?: string }>({ op: what, name });
      const places = answer.references ?? answer.implementations ?? [];
      show(`${what === "references" ? "References to" : "Implementations of"} ${name}`, places, `${answer.total ?? places.length} found. ${answer.basis ?? ""}`);
    } catch (error) {
      setNotice({ type: "error", text: message(error) });
    }
  };

  if (studio.isError) return <Alert type="error">This run could not be loaded: {message(studio.error)}</Alert>;
  if (!s) return <StatusIndicator type="loading">Loading</StatusIndicator>;

  const view = (path: string) => (
    <SpaceBetween size="xs">
      <SpaceBetween direction="horizontal" size="xs" alignItems="center">
        <Box variant="code">{path}</Box>
        <SegmentedControl label="View" selectedId={compare ? "compare" : "edit"} onChange={(e) => setCompare(e.detail.selectedId === "compare")} options={[{ id: "edit", text: "File" }, { id: "compare", text: "Changes" }]} />
        <Button disabled={!s.editable || !dirty(path)} loading={save.isPending} onClick={() => saveIfChanged(path)}>Save</Button>
        {s.editable && file ? <Button onClick={() => window.confirm(`Delete ${path}?`) && void act(async () => { await postStudioEdit({ data: { id: runId, edits: [{ path, expectHash: file.hash, delete: true }] } }); setTabs(tabs.filter((t) => t !== path)); setActive(null); return `${path} was deleted.`; })}>Delete</Button> : null}
      </SpaceBetween>
      {file?.newer ? (
        <Alert type="warning" header="This file has changed in the worktree" action={<SpaceBetween direction="horizontal" size="xs"><Button onClick={() => setFiles({ ...files, [path]: { hash: file.newer!.hash, saved: file.newer!.text, text: file.newer!.text, turn: file.turn + 1 } })}>Take what is there</Button><Button onClick={() => setFiles({ ...files, [path]: { ...file, hash: file.newer!.hash, saved: file.newer!.text, newer: undefined } })}>Keep mine</Button></SpaceBetween>}>
          Your text is based on an older version. Saving it is refused until you have chosen.
        </Alert>
      ) : null}
      {current.isError ? <Alert type="error">{message(current.error)}</Alert> : null}
      {compare ? <Changes runId={runId} path={path} /> : current.data?.found === false ? <Alert type="info">This file cannot be shown: it is gone, holds no text, is over 1 MiB, or its name says that it holds secrets.</Alert> : file ? (
        <CodeEditor
          key={path}
          path={path}
          text={file.text}
          turn={file.turn}
          readOnly={!s.editable}
          goTo={goTo}
          problems={problems.data?.diagnostics ?? []}
          events={{
            change: (text) => setFiles((all) => (all[path] ? { ...all, [path]: { ...all[path], text } } : all)),
            save: () => saveIfChanged(path),
            ask: (what, name, line) => (what === "rename" ? s.editable && setRenaming({ name, line }) : void question(what, name)),
            comment: (from, to) => setComment({ path, from, to }),
            hover: async (name) => {
              const answer = await ask<{ type?: string; documentation?: string }>({ op: "hover", name }).catch(() => null);
              return answer?.type ? [answer.type, answer.documentation].filter(Boolean).join("\n\n") : null;
            },
          }}
        />
      ) : <StatusIndicator type="loading">Loading</StatusIndicator>}
    </SpaceBetween>
  );

  return (
    <SpaceBetween size="m">
      <State runId={runId} studio={s} unsaved={tabs.filter(dirty)} onDone={refresh} onError={(text) => setNotice({ type: "error", text })} />
      {notice ? <Alert type={notice.type} dismissible onDismiss={() => setNotice(null)}><span style={{ whiteSpace: "pre-wrap" }}>{notice.text}</span></Alert> : null}
      {s.problem ? <Alert type="error">The worktree cannot be shown: {s.problem}</Alert> : null}
      {!there && !s.problem ? <Alert type="info">{s.workspace ? "This run has ended and its worktree was removed. What it changed is kept in its patches." : "This run has no worktree yet."} <Link to="/runs/$runId" params={{ runId }}>Go to the run</Link></Alert> : null}
      {there ? (
        <Grid gridDefinition={[{ colspan: { default: 12, m: 3 } }, { colspan: { default: 12, m: 9 } }]}>
          <Explorer runId={runId} studio={s} ask={ask} open={open} openComparison={(path) => (open(path), setCompare(true))} active={active} canCreate={s.editable} onCreate={() => setCreating(true)} onResults={show} />
          <SpaceBetween size="m">
            {tabs.length === 0 ? (
              <Container><Box textAlign="center" color="text-body-secondary" padding="xxl">Choose a file.</Box></Container>
            ) : (
              <Tabs
                variant="container"
                activeTabId={active ?? undefined}
                onChange={(e) => (setActive(e.detail.activeTabId), setGoTo(null))}
                tabs={tabs.map((path) => ({
                  id: path,
                  label: `${path.split("/").at(-1)}${dirty(path) ? " •" : ""}`,
                  content: path === active ? view(path) : null,
                  dismissible: true,
                  dismissLabel: `Close ${path}`,
                  onDismiss: () => {
                    if (dirty(path) && !window.confirm(`${path} has changes that are not saved. Close it anyway?`)) return;
                    const rest = tabs.filter((t) => t !== path);
                    setTabs(rest);
                    setFiles(({ [path]: _, ...others }) => others);
                    if (active === path) setActive(rest.at(-1) ?? null);
                  },
                }))}
              />
            )}
            <Tabs
              variant="container"
              activeTabId={panel}
              onChange={(e) => setPanel(e.detail.activeTabId)}
              tabs={[
                { id: "terminals", label: `Terminals (${s.terminals.filter((t) => t.state === "OPEN").length})`, content: <Terminals runId={runId} studio={s} onDone={refresh} onError={(text) => setNotice({ type: "error", text })} /> },
                { id: "checks", label: "Checks", content: <Checks runId={runId} studio={s} open={open} onDone={refresh} /> },
                { id: "problems", label: `Problems${problems.data?.diagnostics?.length ? ` (${problems.data.diagnostics.length})` : ""}`, content: problems.data?.refused ? <Box>Not checked: {problems.data.refused}</Box> : <SpaceBetween size="xs">{problems.data?.unresolvedImports ? <Box color="text-body-secondary">{problems.data.unresolvedImports} imports have no types here, so problems can be missed or false.</Box> : null}<Places places={(problems.data?.diagnostics ?? []).map((p) => ({ path: p.path, line: p.line, text: `${p.severity} ${p.code}: ${p.message}` }))} open={open} empty={problems.isFetching ? "Checking…" : "No problems are known in this file."} /></SpaceBetween> },
                { id: "results", label: "Results", content: results ? <SpaceBetween size="xs"><Header variant="h3" description={results.note}>{results.title}</Header><Places places={results.places} open={open} empty="Nothing found." /></SpaceBetween> : <Box color="text-body-secondary">Ask in the editor with F12, Shift+F12, Ctrl+F12, or search on the left.</Box> },
                { id: "packages", label: "Packages", content: <Packages runId={runId} studio={s} /> },
                { id: "activity", label: "Activity", content: <Activity runId={runId} studio={s} /> },
              ]}
            />
          </SpaceBetween>
        </Grid>
      ) : null}
      {renaming && active ? <Rename at={renaming} onClose={() => setRenaming(null)} onDone={async (newName, acceptUnresolved) => {
        // The compiler has to know which definition is meant.
        const { symbols } = await ask<{ symbols: Place[] }>({ op: "symbols", name: renaming.name });
        const exact = symbols.filter((x) => x.name === renaming.name);
        const target = exact.find((x) => x.path === active && x.line === renaming.line) ?? (exact.length === 1 ? exact[0] : exact.filter((x) => x.path === active).length === 1 ? exact.find((x) => x.path === active) : undefined);
        if (!target) throw new Error(`${exact.length} definitions have this name. Put the cursor on the one you mean.`);
        const done = await postStudioRename({ data: { id: runId, name: renaming.name, path: target.path, line: target.line, newName, acceptUnresolved } });
        if (!done.ok) throw new Error(done.text);
        setRenaming(null);
        setNotice({ type: "success", text: done.text });
        await refresh();
      }} unsaved={tabs.filter(dirty)} /> : null}
      {comment ? <Comment at={comment} onClose={() => setComment(null)} onSend={(text) => act(async () => { await postRunMessage({ data: { runId, content: `About ${comment.path}:${comment.from}${comment.to > comment.from ? `-${comment.to}` : ""}:\n${text}` } }); setComment(null); return "Sent. The agent reads it before its next step."; })} /> : null}
      {creating ? <Create onClose={() => setCreating(false)} onCreate={(path) => act(async () => { await postStudioEdit({ data: { id: runId, edits: [{ path, create: "\n" }] } }); setCreating(false); open(path); return null; })} /> : null}
    </SpaceBetween>
  );
}

/* --- Who works here now -------------------------------------------------- */

function State({ runId, studio: s, unsaved, onDone, onError }: { runId: string; studio: Studio; unsaved: string[]; onDone: () => Promise<unknown>; onError: (text: string) => void }) {
  const [word, setWord] = useState("");
  const options = { onSuccess: onDone, onError: (error: Error) => onError(error.message) };
  const takeOver = useMutation({ mutationFn: () => postTakeOverAgentRun({ data: { runId, reason: "Taken over in the studio" } }), ...options });
  const pause = useMutation({ mutationFn: () => postPauseAgentRun({ data: { runId, reason: "Paused in the studio" } }), ...options });
  const giveBack = useMutation({ mutationFn: () => postResumeAgentRun({ data: { runId, message: word.trim() || undefined } }), onSuccess: async () => (setWord(""), onDone()), onError: options.onError });
  const parked = ["PAUSED", "BLOCKED"].includes(s.state);
  const ended = ENDED.includes(s.state);
  return (
    <Container
      header={
        <Header
          variant="h2"
          description={s.workspace ? <>Worktree <Box variant="code">{s.workspace.id}</Box>, from commit {s.workspace.baseCommit?.slice(0, 12)}. <Link to="/runs/$runId" params={{ runId }}>The run</Link></> : undefined}
          actions={ended ? null : <SpaceBetween direction="horizontal" size="xs">{parked ? null : <><Button loading={pause.isPending} onClick={() => pause.mutate()}>Pause</Button><Button variant="primary" loading={takeOver.isPending} onClick={() => takeOver.mutate()}>Take over</Button></>}</SpaceBetween>}
        >
          <span aria-live="polite"><StatusIndicator type={ended ? "stopped" : parked ? "pending" : "in-progress"}>{s.editable ? "You can work here. The agent has stopped." : ended ? s.state : parked ? `${s.state}: nobody works here` : `The agent works here (${s.state})`}</StatusIndicator></span>
        </Header>
      }
    >
      {s.editable ? (
        <form onSubmit={(e) => (e.preventDefault(), giveBack.mutate())}>
          <Form actions={<Button formAction="submit" variant="primary" loading={giveBack.isPending} disabled={unsaved.length > 0}>Give back to the agent</Button>}>
            <FormField label="A word to the agent" description={unsaved.length ? `Save first: ${unsaved.join(", ")}` : "Optional. It is told which files you changed either way. Your terminals end."} stretch>
              <Textarea rows={2} value={word} onChange={(e) => setWord(e.detail.value)} />
            </FormField>
          </Form>
        </form>
      ) : null}
    </Container>
  );
}

/* --- Left side ------------------------------------------------------------ */

interface Node { path: string; name: string; children?: Node[] }
function treeOf(paths: string[]): Node[] {
  const root: Node = { path: "", name: "", children: [] };
  const folders = new Map([["", root]]);
  const folder = (path: string): Node => {
    const known = folders.get(path);
    if (known) return known;
    const cut = path.lastIndexOf("/");
    const made: Node = { path, name: path.slice(cut + 1), children: [] };
    folders.set(path, made);
    folder(cut < 0 ? "" : path.slice(0, cut)).children!.push(made);
    return made;
  };
  for (const path of paths) {
    const cut = path.lastIndexOf("/");
    folder(cut < 0 ? "" : path.slice(0, cut)).children!.push({ path, name: path.slice(cut + 1) });
  }
  const sort = (nodes: Node[]): Node[] => nodes.sort((a, b) => Number(!a.children) - Number(!b.children) || a.name.localeCompare(b.name)).map((n) => (n.children && sort(n.children), n));
  return sort(root.children!);
}

const CHANGE = { ADDED: "added", UNTRACKED: "added", MODIFIED: "changed", DELETED: "deleted" } as Record<string, string>;

function Explorer({ runId, studio: s, ask, open, openComparison, active, canCreate, onCreate, onResults }: { runId: string; studio: Studio; ask: <T>(q: Question) => Promise<T>; open: (path: string, line?: number) => void; openComparison: (path: string) => void; active: string | null; canCreate: boolean; onCreate: () => void; onResults: (title: string, places: Place[], note?: string) => void }) {
  const files = useQuery({ queryKey: ["studio-files", runId], queryFn: () => ask<{ total: number; files: string[] }>({ op: "files" }), refetchInterval: 15_000 });
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const tree = useMemo(() => treeOf(files.data?.files ?? []), [files.data]);
  const matching = filter.trim() ? (files.data?.files ?? []).filter((p) => p.toLowerCase().includes(filter.trim().toLowerCase())).slice(0, 100) : null;
  const changed = new Map(s.changed.map((c) => [c.path, CHANGE[c.state] ?? c.state.toLowerCase()]));
  const entry = (path: string, text: string) => <Button variant="inline-link" ariaLabel={`Open ${path}`} onClick={() => open(path)}>{path === active ? <b>{text}</b> : text}</Button>;
  const find = useMutation({
    mutationFn: async (kind: "text" | "symbols") => {
      const wanted = filter.trim();
      if (kind === "text") {
        const found = await ask<{ matches: Place[]; truncated: boolean }>({ op: "search", text: wanted, limit: 200 });
        onResults(`"${wanted}" in all files`, found.matches, found.truncated ? "More lines match than are shown." : `${found.matches.length} lines.`);
      } else {
        const found = await ask<{ symbols: Place[]; total: number }>({ op: "symbols", name: wanted, limit: 100 });
        onResults(`Definitions like ${wanted}`, found.symbols, `${found.total} found.`);
      }
    },
  });
  return (
    <SpaceBetween size="m">
      <Container header={<Header variant="h3" counter={files.data ? `(${files.data.total})` : undefined} actions={<Button iconName="add-plus" variant="icon" ariaLabel="New file" disabled={!canCreate} onClick={onCreate} />}>Files</Header>}>
        <SpaceBetween size="s">
          <FormField label="Find" errorText={find.isError ? message(find.error) : undefined}>
            <Input type="search" value={filter} placeholder="File, name or text" onChange={(e) => setFilter(e.detail.value)} />
          </FormField>
          <SpaceBetween direction="horizontal" size="xs">
            <Button disabled={filter.trim().length < 3} loading={find.isPending && find.variables === "text"} onClick={() => find.mutate("text")}>In all files</Button>
            <Button disabled={!filter.trim()} loading={find.isPending && find.variables === "symbols"} onClick={() => find.mutate("symbols")}>Definitions</Button>
          </SpaceBetween>
          <div style={{ maxHeight: 420, overflow: "auto" }}>
            {files.isError ? <Alert type="error">{message(files.error)}</Alert> : files.isLoading ? <StatusIndicator type="loading">Looking at the repository</StatusIndicator> : matching ? (
              matching.length ? matching.map((path) => <div key={path}>{entry(path, path)}</div>) : <Box color="text-body-secondary">No file has that name.</Box>
            ) : (
              <TreeView
                ariaLabel="Files"
                items={tree}
                expandedItems={expanded}
                onItemToggle={({ detail }) => setExpanded(detail.expanded ? [...expanded, detail.id] : expanded.filter((id) => id !== detail.id))}
                getItemId={(n) => n.path}
                getItemChildren={(n) => n.children}
                renderItem={(n) => ({ content: n.children ? n.name : entry(n.path, n.name), secondaryContent: changed.has(n.path) ? changed.get(n.path) : undefined, announcementLabel: n.name })}
              />
            )}
          </div>
        </SpaceBetween>
      </Container>
      <Container header={<Header variant="h3" counter={`(${s.changed.length})`}>Changes</Header>}>
        {s.changed.length ? s.changed.slice(0, 200).map((c) => <div key={c.path}><Button variant="inline-link" ariaLabel={`Show the changes of ${c.path}`} onClick={() => openComparison(c.path)}>{c.path}</Button> <Box variant="span" color="text-body-secondary">{CHANGE[c.state] ?? c.state.toLowerCase()}</Box></div>) : <Box color="text-body-secondary">Nothing differs from the commit this began from.</Box>}
      </Container>
    </SpaceBetween>
  );
}

function Changes({ runId, path }: { runId: string; path: string }) {
  const compared = useQuery({ queryKey: ["studio-compare", runId, path], queryFn: () => getStudioComparison({ data: { id: runId, path } }), refetchInterval: 5_000 });
  if (compared.isError) return <Alert type="error">{message(compared.error)}</Alert>;
  if (!compared.data) return <StatusIndicator type="loading">Comparing</StatusIndicator>;
  const { before, now } = compared.data;
  return <SpaceBetween size="xs">{before === null || now === null || before === now ? <Box color="text-body-secondary">{before === null ? "This file is new." : now === null ? "This file is deleted." : "This file has not changed."}</Box> : null}<Comparison path={path} before={before ?? ""} now={now ?? ""} /></SpaceBetween>;
}

/* --- Below the editor ----------------------------------------------------- */

function Places({ places, open, empty }: { places: Place[]; open: (path: string, line?: number) => void; empty: string }) {
  return (
    <Table
      variant="borderless"
      items={places}
      empty={<Box color="text-body-secondary">{empty}</Box>}
      columnDefinitions={[
        { id: "at", header: "Where", cell: (p) => <Button variant="inline-link" onClick={() => open(p.path, p.line)}>{`${p.path}:${p.line}`}</Button> },
        { id: "what", header: "What", cell: (p) => <><Box variant="code">{p.text?.trim() ?? [p.kind, [p.container, p.name].filter(Boolean).join(".")].filter(Boolean).join(" ")}</Box>{p.certainty && p.certainty !== "exact" ? ` (${p.certainty})` : ""}</> },
      ]}
    />
  );
}

function Terminals({ runId, studio: s, onDone, onError }: { runId: string; studio: Studio; onDone: () => Promise<unknown>; onError: (text: string) => void }) {
  const [shown, setShown] = useState<string | null>(null);
  // Mine to type in only if I opened it here or the server says so when I try.
  const openOne = useMutation({ mutationFn: () => postTerminal({ data: { runId, cols: 100, rows: 20 } }), onSuccess: async ({ id }) => (await onDone(), setShown(id)), onError: (e) => onError(message(e)) });
  const end = useMutation({ mutationFn: (id: string) => postTerminalClose({ data: { id } }), onSuccess: onDone, onError: (e) => onError(message(e)) });
  const open = s.terminals.filter((t) => t.state === "OPEN" || t.id === shown);
  const one = open.find((t) => t.id === shown) ?? open[0];
  return (
    <SpaceBetween size="s">
      <SpaceBetween direction="horizontal" size="xs">
        <Button iconName="add-plus" disabled={!s.editable} loading={openOne.isPending} onClick={() => openOne.mutate()}>New terminal</Button>
        {open.length > 1 ? <Select ariaLabel="Terminal" selectedOption={one ? { value: one.id, label: `${one.by}, ${new Date(one.openedAt).toLocaleTimeString()}` } : null} options={open.map((t) => ({ value: t.id, label: `${t.by}, ${new Date(t.openedAt).toLocaleTimeString()}` }))} onChange={(e) => setShown(e.detail.selectedOption.value!)} /> : null}
        {one?.state === "OPEN" ? <Button loading={end.isPending} onClick={() => end.mutate(one.id)}>End it</Button> : null}
      </SpaceBetween>
      {one ? (
        <>
          <Box color="text-body-secondary">{one.byAgent ? `${one.by} works in this terminal. You can watch.` : one.mine ? "No network, no secrets of this server, and git only for reading. It ends when you give the run back." : `${one.by} works in this terminal. You can watch.`}</Box>
          <Terminal key={one.id} id={one.id} writable={one.mine && s.editable && one.state === "OPEN"} label={`Terminal of ${one.by}`} />
        </>
      ) : <Box color="text-body-secondary">{s.editable ? "No terminal is open." : "No terminal is open. Take the run over to use one."}</Box>}
    </SpaceBetween>
  );
}

interface Report { exitCode?: number | null; durationMs?: number; findings?: string; stdoutExcerpt?: string; stderrExcerpt?: string }
function Checks({ runId, studio: s, open, onDone }: { runId: string; studio: Studio; open: (path: string, line?: number) => void; onDone: () => Promise<unknown> }) {
  const run = useMutation({ mutationFn: (which: { toolId: string; selector?: string }) => postStudioCheck({ data: { id: runId, toolId: which.toolId as "test.run", selector: which.selector } }), onSettled: onDone });
  const report = run.data ? (JSON.parse(run.data.report) as Report | null) : null;
  const text = [report?.findings, report?.stdoutExcerpt, report?.stderrExcerpt].filter(Boolean).join("\n");
  const files = new Set(useQueryClient().getQueryData<{ files: string[] }>(["studio-files", runId])?.files ?? []);
  const places = [...new Map([...text.matchAll(/([\w@.+-]+(?:\/[\w@.+-]+)*\.\w+):(\d+)/g)].filter((m) => files.has(m[1])).map((m) => [m[0], { path: m[1], line: Number(m[2]), text: "named in the output" }])).values()].slice(0, 20);
  return (
    <SpaceBetween size="s">
      {s.checks.length ? <SpaceBetween direction="horizontal" size="xs">{s.checks.map((c) => c.selectors.length ? (
        <ButtonDropdown key={c.toolId} disabled={!s.editable} loading={run.isPending && run.variables.toolId === c.toolId} items={[{ id: "", text: "All" }, ...c.selectors.map((id) => ({ id, text: id }))]} onItemClick={(e) => run.mutate({ toolId: c.toolId, selector: e.detail.id || undefined })}>{c.toolId}</ButtonDropdown>
      ) : <Button key={c.toolId} disabled={!s.editable || run.isPending} loading={run.isPending && run.variables.toolId === c.toolId} onClick={() => run.mutate({ toolId: c.toolId })}>{c.toolId}</Button>)}</SpaceBetween> : <Box color="text-body-secondary">No checks are set up for this repository.</Box>}
      {s.checks.some((c) => c.services.length) ? <Box color="text-body-secondary">{s.checks.filter((c) => c.services.length).map((c) => `${c.toolId} starts ${c.services.join(", ")} beside it`).join("; ")}.</Box> : null}
      {run.isError ? <Alert type="error">{message(run.error)}</Alert> : null}
      {run.data ? <StatusIndicator type={run.data.ok ? "success" : "error"}>{run.data.ok ? "Passed" : (run.data.error ?? "Failed")}{report?.durationMs ? ` after ${(report.durationMs / 1000).toFixed(1)} s` : ""}</StatusIndicator> : null}
      {places.length ? <Places places={places} open={open} empty="" /> : null}
      {text ? <div style={{ maxHeight: 360, overflow: "auto" }}><Box variant="pre">{text}</Box></div> : null}
    </SpaceBetween>
  );
}

const PACKAGES = { ready: ["success", "There"], missing: ["warning", "Not installed"], "no-lock-file": ["warning", "Has no lock file"], "no-program": ["stopped", "The worker does not have this program"], "not-allowed": ["stopped", "The worker may not reach this registry"] } as const;
interface Project { ecosystem: string; state: keyof typeof PACKAGES; lockFile: string | null; made: { packages: number; durationMs: number } | null }
function Packages({ runId, studio: s }: { runId: string; studio: Studio }) {
  const qc = useQueryClient();
  const state = useQuery({ queryKey: ["studio-packages", runId], queryFn: async () => JSON.parse(await getStudioDependencies({ data: { id: runId } })) as Project[] });
  const install = useMutation({ mutationFn: (p: { ecosystem: string; updateLockFile: boolean }) => postStudioInstall({ data: { id: runId, ecosystem: p.ecosystem as "npm", updateLockFile: p.updateLockFile } }), onSettled: () => qc.invalidateQueries({ queryKey: ["studio-packages", runId] }) });
  const may = s.editable && Boolean(s.rules?.installs);
  return (
    <SpaceBetween size="s">
      {s.rules?.installs ? null : <Box color="text-body-secondary">Installing packages is not allowed in this repository. <Link to="/repositories">Its rules</Link></Box>}
      {state.isError ? <Alert type="error">{message(state.error)}</Alert> : null}
      {install.isError ? <Alert type="error"><span style={{ whiteSpace: "pre-wrap" }}>{message(install.error)}</span></Alert> : null}
      <Table
        variant="borderless"
        loading={state.isLoading}
        items={state.data ?? []}
        empty={<Box color="text-body-secondary">No project with packages was found at the top of this repository.</Box>}
        columnDefinitions={[
          { id: "what", header: "Packages", cell: (p) => p.ecosystem },
          { id: "lock", header: "Lock file", cell: (p) => p.lockFile ?? "none" },
          { id: "state", header: "State", cell: (p) => <StatusIndicator type={PACKAGES[p.state]?.[0] ?? "info"}>{PACKAGES[p.state]?.[1] ?? p.state}{p.made ? `: ${p.made.packages} packages` : ""}</StatusIndicator> },
          { id: "do", header: "", cell: (p) => <SpaceBetween direction="horizontal" size="xs">{p.state === "missing" ? <Button disabled={!may} loading={install.isPending && install.variables.ecosystem === p.ecosystem} onClick={() => install.mutate({ ecosystem: p.ecosystem, updateLockFile: false })}>Install</Button> : null}{["npm", "pnpm"].includes(p.ecosystem) && p.state !== "not-allowed" && p.state !== "no-program" ? <Button disabled={!may || install.isPending} onClick={() => install.mutate({ ecosystem: p.ecosystem, updateLockFile: true })}>Update lock file and install</Button> : null}</SpaceBetween> },
        ]}
      />
    </SpaceBetween>
  );
}

function Activity({ runId, studio: s }: { runId: string; studio: Studio }) {
  const ended = ENDED.includes(s.state);
  const run = useQuery({ queryKey: ["agent-run", runId], queryFn: () => getAgentRun({ data: { id: runId } }), refetchInterval: ended ? false : 2_000 });
  const work = useQuery({ queryKey: ["run-work", runId], queryFn: () => getRunWork({ data: { id: runId } }), refetchInterval: ended ? false : 2_000 });
  const calls = [...(run.data?.toolExecutions ?? [])].reverse().slice(0, 30);
  return (
    <SpaceBetween size="s">
      {work.data?.live?.text ? <Box variant="pre">{work.data.live.text.slice(-1_000)}</Box> : null}
      {s.interventions.map((i) => <Box key={i.id}>{new Date(i.startedAt).toLocaleString()}: {i.by} {i.endedAt ? (i.changed.length ? `changed ${i.changed.map((c) => `${c.path} (${c.change})`).join(", ")}` : "changed nothing") : "works here now"}</Box>)}
      <Table
        variant="borderless"
        items={calls}
        empty={<Box color="text-body-secondary">The agent has used no tool yet.</Box>}
        columnDefinitions={[
          { id: "when", header: "When", cell: (c) => new Date(c.createdAt).toLocaleTimeString() },
          { id: "tool", header: "Tool", cell: (c) => c.toolId },
          { id: "on", header: "On", cell: (c) => String((c.input as Record<string, unknown>).path ?? (c.input as Record<string, unknown>).name ?? "") },
          { id: "state", header: "State", cell: (c) => <StatusIndicator type={c.state === "SUCCEEDED" ? "success" : ["FAILED", "DENIED"].includes(c.state) ? "error" : "in-progress"}>{c.failureMessage?.slice(0, 200) ?? c.state}</StatusIndicator> },
        ]}
      />
    </SpaceBetween>
  );
}

/* --- Small dialogs --------------------------------------------------------- */

function Rename({ at, unsaved, onClose, onDone }: { at: { name: string }; unsaved: string[]; onClose: () => void; onDone: (newName: string, acceptUnresolved: boolean) => Promise<void> }) {
  const [name, setName] = useState(at.name);
  const go = useMutation({ mutationFn: (accept: boolean) => onDone(name.trim(), accept) });
  const uncertain = go.isError && /without a known type/.test(message(go.error));
  return (
    <Modal visible onDismiss={onClose} header={`Rename ${at.name}`} footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs"><Button onClick={onClose}>Cancel</Button>{uncertain ? <Button loading={go.isPending} onClick={() => go.mutate(true)}>Rename the rest</Button> : null}<Button variant="primary" loading={go.isPending} disabled={!name.trim() || name.trim() === at.name || unsaved.length > 0} onClick={() => go.mutate(false)}>Rename</Button></SpaceBetween></Box>}>
      <FormField label="New name" description={unsaved.length ? `Save first: ${unsaved.join(", ")}` : "Every use that the compiler finds is renamed."} errorText={go.isError ? message(go.error) : undefined}>
        <Input value={name} onChange={(e) => setName(e.detail.value)} />
      </FormField>
    </Modal>
  );
}

function Comment({ at, onClose, onSend }: { at: { path: string; from: number; to: number }; onClose: () => void; onSend: (text: string) => Promise<void> }) {
  const [text, setText] = useState("");
  return (
    <Modal visible onDismiss={onClose} header={`About ${at.path}:${at.from}${at.to > at.from ? `-${at.to}` : ""}`} footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs"><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!text.trim()} onClick={() => void onSend(text.trim())}>Send</Button></SpaceBetween></Box>}>
      <FormField label="Comment for the agent"><Textarea rows={4} value={text} onChange={(e) => setText(e.detail.value)} /></FormField>
    </Modal>
  );
}

function Create({ onClose, onCreate }: { onClose: () => void; onCreate: (path: string) => Promise<void> }) {
  const [path, setPath] = useState("");
  return (
    <Modal visible onDismiss={onClose} header="New file" footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs"><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!path.trim()} onClick={() => void onCreate(path.trim())}>Create</Button></SpaceBetween></Box>}>
      <FormField label="Path" description="From the top of the repository."><Input value={path} placeholder="src/example.ts" onChange={(e) => setPath(e.detail.value)} /></FormField>
    </Modal>
  );
}
