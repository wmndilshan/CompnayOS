import type { RiskLevel } from "./types.ts";

export type ToolKind =
  | "search"
  | "workspace"
  | "language"
  | "git"
  | "test"
  | "review"
  | "runtime"
  | "browser"
  | "architecture"
  | "govern"
  | "comms";

export interface ToolDef {
  id: string;
  name: string;
  kind: ToolKind;
  risk: RiskLevel;
  summary: string;
  mcp: string | null;
}

export const CODING_TOOLS: ToolDef[] = [
  { id: "search.grep", name: "Grep", kind: "search", risk: "low", summary: "Exact text search across the worktree.", mcp: "filesystem" },
  { id: "search.glob", name: "Glob", kind: "search", risk: "low", summary: "Find files by name, extension, or glob pattern.", mcp: "filesystem" },
  { id: "search.semantic", name: "Semantic search", kind: "search", risk: "low", summary: "Hybrid BM25 + symbols + import neighbors over the device-memory index.", mcp: null },
  { id: "rag.plan", name: "Plan query", kind: "search", risk: "low", summary: "Extract intent, @files, symbols, and layers from the prompt before retrieve.", mcp: null },
  { id: "rag.index", name: "Index memory", kind: "search", risk: "low", summary: "Build an inverted index + import graph of the worktree in device RAM.", mcp: null },
  { id: "rag.pack", name: "Pack context", kind: "search", risk: "low", summary: "Fit only the chunks the model needs into the token budget. Drop the rest.", mcp: null },
  { id: "search.web", name: "Web search", kind: "search", risk: "low", summary: "Search Stripe, hexagonal, and Prisma docs. Ranked snippets, not a full crawl.", mcp: null },
  { id: "file.list", name: "List directory", kind: "workspace", risk: "low", summary: "List files and folders in the sandbox worktree.", mcp: "filesystem" },
  { id: "file.read", name: "Read file", kind: "workspace", risk: "low", summary: "Open a source file inside the sandbox worktree.", mcp: "filesystem" },
  { id: "file.create", name: "Create file", kind: "workspace", risk: "medium", summary: "Add a new source file (ports, adapters, tests).", mcp: "filesystem" },
  { id: "file.edit", name: "Edit file", kind: "workspace", risk: "medium", summary: "Write an isolated candidate file. Diff is computed with Myers hunks, not a full dump.", mcp: "filesystem" },
  { id: "file.apply_patch", name: "Apply patch", kind: "workspace", risk: "medium", summary: "Apply a unified diff to one or more files.", mcp: "filesystem" },
  { id: "file.rename", name: "Rename file", kind: "workspace", risk: "medium", summary: "Move or rename a path, updating imports when safe.", mcp: "filesystem" },
  { id: "file.delete", name: "Delete file", kind: "workspace", risk: "high", summary: "Remove a file from the candidate worktree.", mcp: "filesystem" },
  { id: "lsp.diagnostics", name: "Typecheck", kind: "language", risk: "low", summary: "Run the language service on the isolated patch.", mcp: null },
  { id: "lsp.completion", name: "Completion", kind: "language", risk: "low", summary: "Symbol completion from the language server.", mcp: null },
  { id: "lsp.definition", name: "Go to definition", kind: "language", risk: "low", summary: "Jump to the symbol definition in the worktree.", mcp: null },
  { id: "lsp.references", name: "Find references", kind: "language", risk: "low", summary: "List every use of a symbol before editing it.", mcp: null },
  { id: "code.outline", name: "Outline file", kind: "language", risk: "low", summary: "List what one file defines, imports and is imported by.", mcp: null },
  { id: "code.impact", name: "Change impact", kind: "language", risk: "low", summary: "Files and tests that depend on a file or symbol, from the import graph.", mcp: null },
  { id: "code.callers", name: "Find callers", kind: "language", risk: "low", summary: "Functions that call a function, up to five calls away.", mcp: null },
  { id: "code.callees", name: "Find callees", kind: "language", risk: "low", summary: "What a function calls, and where that is defined.", mcp: null },
  { id: "code.implementations", name: "Find implementations", kind: "language", risk: "low", summary: "Types that extend or implement a type, or override a method.", mcp: null },
  { id: "code.environment", name: "Detect environment", kind: "language", risk: "low", summary: "Languages, package managers, scripts and tools declared by the repository's manifests.", mcp: null },
  { id: "lsp.hover", name: "Hover type", kind: "language", risk: "low", summary: "Show type and docstring at a cursor position.", mcp: null },
  { id: "lsp.format", name: "Format", kind: "language", risk: "low", summary: "Format the candidate files with the project formatter.", mcp: null },
  { id: "lint.run", name: "Lint", kind: "language", risk: "low", summary: "Run the project linter on the isolated patch.", mcp: null },
  // Phase D Slice 16. `build.run` completes the trio of governed developer
  // tools; `lint.run` and `test.run` already had catalog entries. Medium risk,
  // matching `test.run`: a build writes only inside an already-isolated
  // worktree, reaches no network, and publishes nothing.
  { id: "build.run", name: "Build", kind: "language", risk: "medium", summary: "Compile the project inside the isolated worktree under a sandbox profile.", mcp: null },
  { id: "git.status", name: "Git status", kind: "git", risk: "low", summary: "Working tree and index for the agent worktree.", mcp: "git" },
  { id: "git.diff", name: "Git diff", kind: "git", risk: "low", summary: "Myers unified hunks. Only changed lines plus context, git format.", mcp: "git" },
  { id: "git.log", name: "Git log", kind: "git", risk: "low", summary: "Recent commits that explain why a file looks this way.", mcp: "git" },
  { id: "git.blame", name: "Git blame", kind: "git", risk: "low", summary: "Line authorship for the file under edit.", mcp: "git" },
  { id: "git.branch", name: "Git branch", kind: "git", risk: "low", summary: "List and create branches on the isolated worktree.", mcp: "git" },
  { id: "git.worktree", name: "Git worktree", kind: "git", risk: "medium", summary: "Create an isolated worktree from main.", mcp: "git" },
  { id: "git.stash", name: "Git stash", kind: "git", risk: "medium", summary: "Park uncommitted work while switching context.", mcp: "git" },
  { id: "git.commit", name: "Git commit", kind: "git", risk: "high", summary: "Commit the approved patch. Needs a checkpoint.", mcp: "git" },
  { id: "git.push", name: "Git push", kind: "git", risk: "high", summary: "Push the feature branch. Never force-pushes main.", mcp: "git" },
  { id: "code.rename", name: "Rename symbol", kind: "language", risk: "medium", summary: "Rename a TypeScript or JavaScript symbol everywhere the compiler finds it, all files or none.", mcp: null },
  { id: "test.run", name: "Run tests", kind: "test", risk: "medium", summary: "Execute unit, contract, and idempotency cases on the candidate worktree.", mcp: null },
  { id: "test.coverage", name: "Coverage", kind: "test", risk: "low", summary: "Report which lines the new tests actually hit.", mcp: null },
  { id: "test.watch", name: "Test watch", kind: "test", risk: "low", summary: "Re-run affected tests as the patch changes.", mcp: null },
  { id: "test.backtest", name: "Backtest ledger", kind: "test", risk: "medium", summary: "Replay historical charges. Hex must collapse duplicate keys; legacy double-bills.", mcp: null },
  { id: "test.fuzz", name: "Fuzz charges", kind: "test", risk: "medium", summary: "Seeded generator: amounts, missing keys, replays, junk currency. Shrinks a failing case.", mcp: null },
  { id: "test.verify", name: "Verify invariants", kind: "test", risk: "low", summary: "Check ∀ amount, key, replay. Counterexamples and coverage, not a pass/fail dump.", mcp: null },
  { id: "test.pbt", name: "Property-based test", kind: "test", risk: "low", summary: "Hypothesis phases, fast-check commands, jqwik edge mixin. Shrinks a stateful trace.", mcp: null },
  { id: "qa.find", name: "Find bugs", kind: "test", risk: "low", summary: "QA scans the candidate worktree. Fail-open charges, zero amounts, fat controllers.", mcp: null },
  { id: "qa.fix", name: "Fix QA bugs", kind: "test", risk: "medium", summary: "Surgical fail-closed fixes at the HTTP edge. Does not rewrite hexagonal architecture.", mcp: null },
  { id: "qa.retest", name: "Retest after fix", kind: "test", risk: "medium", summary: "QA re-runs the gate after a surgical fix. Cannot commit or push.", mcp: null },
  { id: "security.scan", name: "Security scan", kind: "review", risk: "low", summary: "Secrets, fail-open charges, PAN logs. Never packs .env into the prompt.", mcp: null },
  { id: "skill.inject", name: "Inject SKILL.md", kind: "govern", risk: "low", summary: "Compile assigned SKILL.md files into the agent prompt under a token budget.", mcp: null },
  { id: "skill.bound", name: "Enforce boundary", kind: "govern", risk: "low", summary: "Path and tool allow-list. Out of lane is denied — never a silent override.", mcp: null },
  { id: "review.pr", name: "PR review", kind: "review", risk: "low", summary: "Coordinator runs policy, security, quality, and test specialists on the patch.", mcp: null },
  { id: "review.policy", name: "Policy specialist", kind: "review", risk: "low", summary: "Flags vendor SDKs and ORM leaking into domain or application.", mcp: null },
  { id: "review.security", name: "Security specialist", kind: "review", risk: "low", summary: "Idempotency, secrets, and PAN logging on the payment path.", mcp: null },
  { id: "review.quality", name: "Quality specialist", kind: "review", risk: "low", summary: "Fat controllers, leftover services, and dead hexagonal violations.", mcp: null },
  { id: "review.tests", name: "Tests specialist", kind: "review", risk: "low", summary: "Checks the patch landed with failure cases, not just happy paths.", mcp: null },
  { id: "review.comment", name: "Review comment", kind: "review", risk: "low", summary: "Posts an inline comment on the candidate patch.", mcp: null },
  { id: "review.summarize", name: "Review summary", kind: "review", risk: "low", summary: "Coordinator verdict. Live Grok is optional and user-initiated.", mcp: null },
  { id: "sandbox.create", name: "Create sandbox", kind: "runtime", risk: "medium", summary: "Network-isolated sandbox: 1 CPU, 1 GB, 120s.", mcp: null },
  { id: "sandbox.exec", name: "Sandbox exec", kind: "runtime", risk: "medium", summary: "Run a JavaScript, Python or Bash script that reads the worktree but cannot write it; it may print edits to apply.", mcp: null },
  { id: "terminal.exec", name: "Terminal", kind: "runtime", risk: "medium", summary: "Interactive shell in the run's worktree, in the sandbox, where the repository allows it.", mcp: null },
  { id: "package.install", name: "Install package", kind: "runtime", risk: "high", summary: "Fetch the packages of a lock file, or of a changed manifest, where the repository allows it. A person approves each time.", mcp: null },
  { id: "browser.navigate", name: "Open page", kind: "browser", risk: "low", summary: "Navigate the preview browser to a path or URL.", mcp: null },
  { id: "browser.screenshot", name: "Screenshot", kind: "browser", risk: "low", summary: "Capture the preview for visual QA.", mcp: null },
  { id: "browser.interact", name: "Click / type", kind: "browser", risk: "medium", summary: "Drive the preview: click, type, and assert.", mcp: null },
  { id: "architecture.analyze", name: "Analyze architecture", kind: "architecture", risk: "low", summary: "Build the actual dependency graph and list violations.", mcp: null },
  { id: "architecture.validate", name: "Validate architecture", kind: "architecture", risk: "low", summary: "Check the proposed graph against hexagonal policy.", mcp: null },
  { id: "architecture.diagram", name: "Render diagram", kind: "architecture", risk: "low", summary: "Draw the layered graph (API → domain → infra).", mcp: null },
  { id: "policy.resolve", name: "Resolve policy", kind: "architecture", risk: "medium", summary: "Pick split-layers, keep-higher, or a scoped migrate exception. Never a silent override.", mcp: null },
  { id: "policy.detect", name: "Detect conflicts", kind: "architecture", risk: "low", summary: "Compile skills and architecture leaks into hexagonal policy cases.", mcp: null },
  { id: "consensus.propose", name: "Propose log entry", kind: "govern", risk: "medium", summary: "Leader appends a hexagonal resolution to the replicated log.", mcp: null },
  { id: "consensus.vote", name: "Cast vote", kind: "govern", risk: "low", summary: "Grant or deny a policy log entry. Commit needs a majority.", mcp: null },
  { id: "consensus.elect", name: "Elect leader", kind: "govern", risk: "low", summary: "Start a new term. Majority of the cluster elects the leader.", mcp: null },
  { id: "consensus.commit", name: "Commit quorum", kind: "govern", risk: "medium", summary: "Commit the log after quorum. Applies the hexagonal strategy.", mcp: null },
  { id: "consensus.heartbeat", name: "Heartbeat", kind: "govern", risk: "low", summary: "Leader AppendEntries: replicate the log and collect follower ballots.", mcp: null },
  { id: "consensus.partition", name: "Partition node", kind: "govern", risk: "medium", summary: "Isolate a Raft node. It cannot vote or receive the log until healed.", mcp: null },
  { id: "paxos.prepare", name: "Prepare ballot", kind: "govern", risk: "medium", summary: "Phase 1a: proposer sends Prepare(n). Acceptors promise not to accept lower ballots.", mcp: null },
  { id: "paxos.accept", name: "Accept value", kind: "govern", risk: "medium", summary: "Phase 2a: after a majority of promises, send Accept(n, v). v may be forced by P2c.", mcp: null },
  { id: "paxos.learn", name: "Learn chosen", kind: "govern", risk: "low", summary: "A majority of Accepted messages chooses the value. Learners apply it. Not a silent override.", mcp: null },
  { id: "paxos.duel", name: "Duel proposers", kind: "govern", risk: "low", summary: "Two proposers raise ballots forever. No value is chosen until a distinguished proposer yields.", mcp: null },
  { id: "bft.preprepare", name: "Pre-prepare", kind: "govern", risk: "medium", summary: "PBFT primary assigns a sequence and digest. Backups echo Prepare, then Commit.", mcp: null },
  { id: "bft.commit", name: "Commit certificate", kind: "govern", risk: "medium", summary: "Execute after 2f+1 matching commits. A liar cannot forge an honest certificate.", mcp: null },
  { id: "bft.viewchange", name: "View change", kind: "govern", risk: "low", summary: "Rotate the primary after a Byzantine or silent leader. New view, new pre-prepare.", mcp: null },
  { id: "bft.byzantine", name: "Mark Byzantine", kind: "govern", risk: "medium", summary: "A replica starts equivocating: different digests to different peers.", mcp: null },
  { id: "message.send", name: "Send message", kind: "comms", risk: "low", summary: "A2A message on the project thread.", mcp: null },
  { id: "message.conflict", name: "Raise conflict", kind: "comms", risk: "low", summary: "An agent disagrees. Conflicts stay open until a higher scope decides — never a silent override.", mcp: null },
  { id: "swarm.split", name: "Split lanes", kind: "comms", risk: "low", summary: "CTO splits work into parallel lanes with disjoint file claims.", mcp: null },
  { id: "task.assign", name: "Assign task", kind: "comms", risk: "medium", summary: "Hand a task to a report or peer.", mcp: null },
  { id: "command.dispatch", name: "Dispatch command", kind: "govern", risk: "medium", summary: "Operator order into the company cascade.", mcp: null },
  { id: "approval.decide", name: "Approve / reject", kind: "govern", risk: "high", summary: "Human checkpoint on architecture and commits.", mcp: null },
  { id: "run.takeover", name: "Take over run", kind: "govern", risk: "high", summary: "Pause an agent run and continue as the operator.", mcp: null },
  { id: "company.roster", name: "Company roster", kind: "govern", risk: "low", summary: "Who is on the payroll and which tools they may run.", mcp: null },
  { id: "company.capacity", name: "Team capacity", kind: "govern", risk: "low", summary: "Load per team. Split work when backend is over 80.", mcp: null },
  { id: "company.audit", name: "Company audit", kind: "govern", risk: "low", summary: "Recent tool use across the company. Not a silent override log.", mcp: null },
  { id: "workflow.builder", name: "Workflow builder", kind: "govern", risk: "low", summary: "Inspect the visual automation graph.", mcp: null },
  { id: "workflow.save", name: "Save workflow", kind: "govern", risk: "medium", summary: "Persist a canvas definition. Engine executes the contract, not the pixels.", mcp: null },
  { id: "credential.read", name: "List credentials", kind: "govern", risk: "low", summary: "Public metadata only: name, provider, last 4. Never plaintext.", mcp: null },
  { id: "credential.write", name: "Store credential", kind: "govern", risk: "critical", summary: "Seal a secret into the vault. Ciphertext only. Never logged.", mcp: null },
  { id: "credential.test", name: "Test credential", kind: "govern", risk: "medium", summary: "Open the seal server-side, confirm fields exist, re-seal. Audit last 4 only.", mcp: null },
];

/** Tools of a team at work. Their adapters are in application/org-tools.ts. */
CODING_TOOLS.push(
  { id: "task.list", name: "List tasks", kind: "runtime", risk: "low", summary: "The state, patch and reviews of every task this run gave out.", mcp: null },
  { id: "task.integrate", name: "Integrate tasks", kind: "runtime", risk: "medium", summary: "Bring reviewed patches into the coordinator's own worktree.", mcp: null },
  { id: "knowledge.propose", name: "Propose knowledge", kind: "comms", risk: "low", summary: "Keep a fact about the repository for a person to confirm.", mcp: null },
  { id: "review.submit", name: "Submit review", kind: "review", risk: "medium", summary: "Approve or reject the exact patch this run was asked to review.", mcp: null },
);

export const TOOL_BY_ID = new Map(CODING_TOOLS.map((t) => [t.id, t]));

export const ROLE_TOOLS: Record<string, string[]> = {
  operator: ["command.dispatch", "approval.decide", "run.takeover", "consensus.vote", "consensus.elect", "consensus.partition", "consensus.heartbeat", "paxos.duel", "bft.byzantine", "bft.viewchange", "company.roster", "company.capacity", "company.audit", "workflow.builder", "workflow.save", "credential.read", "credential.write", "skill.bound", "security.scan"],
  ceo: ["code.outline", "code.impact", "code.callers", "code.environment", "lsp.definition", "lsp.references", "rag.pack", "file.read", "git.status", "git.diff", "task.assign", "task.list", "task.integrate", "message.send", "test.run", "lint.run", "build.run", "company.roster", "company.capacity"],
  // A lead does small work alone; giving it out costs more than it saves.
  cto: ["file.list", "file.edit", "file.create", "file.apply_patch", "file.rename", "file.delete", "code.rename", "search.grep", "search.glob", "lsp.diagnostics", "code.outline", "code.impact", "code.callers", "code.environment", "lsp.definition", "lsp.references", "rag.pack", "file.read", "git.status", "git.diff", "task.assign", "task.list", "task.integrate", "message.send", "test.run", "lint.run", "build.run", "review.submit", "knowledge.propose", "architecture.analyze", "architecture.validate", "architecture.diagram", "swarm.split", "message.conflict", "policy.resolve", "policy.detect", "consensus.propose", "consensus.commit", "consensus.elect", "consensus.heartbeat", "paxos.prepare", "paxos.accept", "paxos.learn", "bft.preprepare", "bft.commit"],
  architect: [
    "review.submit", "knowledge.propose", "git.status", "git.diff",
    "code.outline",
    "code.impact",
    "code.callers",
    "code.callees",
    "code.implementations",
    "code.environment",
    "lsp.definition",
    "lsp.references",
    "lsp.hover",
    "lsp.diagnostics",
    "search.semantic",
    "search.grep",
    "search.glob",
    "search.web",
    "rag.plan",
    "rag.index",
    "rag.pack",
    "file.list",
    "file.read",
    "architecture.analyze",
    "architecture.validate",
    "architecture.diagram",
    "review.policy",
    "message.send",
    "message.conflict",
    "policy.resolve",
    "consensus.vote",
    "paxos.prepare",
    "paxos.accept",
    "skill.inject",
    "skill.bound",
  ],
  backend: [
    "message.send", "review.submit", "knowledge.propose",
    "code.outline",
    "code.impact",
    "code.callers",
    "code.callees",
    "code.implementations",
    "code.environment",
    "search.grep",
    "search.glob",
    "search.semantic",
    "search.web",
    "rag.plan",
    "rag.index",
    "rag.pack",
    "file.list",
    "file.read",
    "file.edit",
    "code.rename",
    "file.create",
    "file.apply_patch",
    "file.rename",
    "file.delete",
    "lsp.diagnostics",
    "lsp.completion",
    "lsp.definition",
    "lsp.references",
    "lsp.hover",
    "lsp.format",
    "lint.run",
    // Phase D Slice 16. `build.run` is granted to the BACKEND role only, and
    // deliberately not to qa/security/architect. A build is the engineer's
    // inner loop; QA verifies behaviour through `test.run`, which it already
    // has. The asymmetry is the point — it is what makes "a QA agent is
    // refused build.run, with no process ever spawned" a real policy decision
    // rather than a test fixture, and it is asserted as such.
    "build.run",
    "git.status",
    "git.diff",
    "git.log",
    "git.blame",
    "git.branch",
    "git.worktree",
    "git.stash",
    "git.commit",
    "git.push",
    "test.run",
    "test.coverage",
    "test.backtest",
    "test.fuzz",
    "test.verify",
    "test.pbt",
    "qa.find",
    "qa.fix",
    "security.scan",
    "skill.inject",
    "skill.bound",
    "review.pr",
    "review.policy",
    "review.security",
    "review.quality",
    "review.tests",
    "review.comment",
    "review.summarize",
    "sandbox.create",
    "sandbox.exec",
    "terminal.exec",
    "package.install",
    "architecture.analyze",
    "architecture.diagram",
    "message.conflict",
    "paxos.prepare",
    "paxos.duel",
  ],
  qa: [
    "review.submit", "knowledge.propose",
    "code.outline",
    "code.impact",
    "code.callers",
    "code.callees",
    "code.implementations",
    "code.environment",
    "lsp.definition",
    "lsp.references",
    "lsp.hover",
    "lsp.diagnostics",
    "rag.pack",
    "file.read",
    "file.list",
    "search.grep",
    "search.glob",
    "test.run",
    "test.coverage",
    "test.backtest",
    "test.fuzz",
    "test.verify",
    "test.pbt",
    "qa.find",
    "qa.fix",
    "qa.retest",
    "security.scan",
    "skill.inject",
    "skill.bound",
    "review.pr",
    "review.tests",
    "review.comment",
    "browser.navigate",
    "browser.screenshot",
    "browser.interact",
    "git.diff",
    "git.status",
    "architecture.validate",
    "message.send",
    "message.conflict",
    "paxos.learn",
  ],
  security: [
    "review.submit", "knowledge.propose", "message.send", "git.status",
    "code.outline",
    "code.impact",
    "code.callers",
    "code.callees",
    "code.implementations",
    "code.environment",
    "lsp.definition",
    "lsp.references",
    "lsp.hover",
    "lsp.diagnostics",
    "rag.pack",
    "file.read",
    "file.list",
    "search.grep",
    "review.security",
    "security.scan",
    "skill.inject",
    "skill.bound",
    "git.diff",
    "message.conflict",
    "test.run",
  ],
};

export function toolsForRole(role: string, kind: "human" | "agent"): string[] {
  const r = role.toLowerCase();
  if (kind === "human" || r.includes("operator")) return ROLE_TOOLS.operator;
  if (/\bceo\b/.test(r)) return ROLE_TOOLS.ceo;
  if (/\bcto\b/.test(r)) return ROLE_TOOLS.cto;
  if (r.includes("architect")) return ROLE_TOOLS.architect;
  if (r.includes("security")) return ROLE_TOOLS.security;
  if (/\bqa\b/.test(r) || r.includes("quality")) return ROLE_TOOLS.qa;
  if (r.includes("backend") || r.includes("engineer")) return ROLE_TOOLS.backend;
  return ["message.send"];
}

export function mergeTools(role: string, kind: "human" | "agent", existing: string[]): string[] {
  const set = new Set([...toolsForRole(role, kind), ...existing]);
  return CODING_TOOLS.map((t) => t.id).filter((id) => set.has(id)).concat([...set].filter((id) => !TOOL_BY_ID.has(id)));
}

export const STEP_TOOL: Record<string, string> = {
  command: "command.dispatch",
  watch: "command.dispatch",
  approve: "approval.decide",
  takeover: "run.takeover",
  goal: "task.assign",
  assign: "task.assign",
  review: "message.send",
  policy: "architecture.analyze",
  capacity: "task.assign",
  delegate: "task.assign",
  retrieve: "rag.pack",
  propose: "architecture.analyze",
  validate: "architecture.validate",
  plan: "search.semantic",
  read: "file.read",
  edit: "file.edit",
  test: "test.run",
  pr: "review.pr",
  cases: "file.read",
  run: "test.run",
  block: "git.diff",
  receive: "message.send",
  execute: "sandbox.exec",
  report: "message.send",
  conflict: "message.conflict",
  split: "swarm.split",
  elect: "consensus.elect",
  quorum: "consensus.commit",
  vote: "consensus.vote",
  prepare: "paxos.prepare",
  accept: "paxos.accept",
  learn: "paxos.learn",
  duel: "paxos.duel",
  backtest: "test.backtest",
  fuzz: "test.fuzz",
  verify: "test.verify",
  pbt: "test.pbt",
  web: "search.web",
  roster: "company.roster",
  bugs: "qa.find",
  hotfix: "qa.fix",
  retest: "qa.retest",
  scan: "security.scan",
  inject: "skill.inject",
  bound: "skill.bound",
};

export const TOOL_KINDS: ToolKind[] = [
  "search",
  "workspace",
  "language",
  "git",
  "test",
  "review",
  "runtime",
  "browser",
  "architecture",
  "govern",
  "comms",
];

export const KIND_LABEL: Record<ToolKind, string> = {
  search: "Search",
  workspace: "Workspace",
  language: "Language",
  git: "Git",
  test: "Test",
  review: "Review",
  runtime: "Sandbox",
  browser: "Browser",
  architecture: "Architecture",
  govern: "Govern",
  comms: "Comms",
};

export const CODING_LOOP: { step: number; label: string; toolId: string }[] = [
  { step: 1, label: "Search", toolId: "search.grep" },
  { step: 2, label: "Open", toolId: "file.read" },
  { step: 3, label: "Edit", toolId: "file.edit" },
  { step: 4, label: "Typecheck", toolId: "lsp.diagnostics" },
  { step: 5, label: "Test", toolId: "test.run" },
  { step: 6, label: "Review", toolId: "review.pr" },
  { step: 7, label: "Commit", toolId: "git.commit" },
];

/** Canonical edges drawn on the tools graph — one path, labeled, no spaghetti. */
export const CODING_LOOP_EDGES: [string, string, string][] = [
  ["search.grep", "file.read", "1 open"],
  ["search.glob", "file.read", ""],
  ["search.web", "rag.pack", "docs"],
  ["search.semantic", "rag.pack", "pack"],
  ["rag.plan", "rag.index", ""],
  ["rag.index", "search.semantic", ""],
  ["rag.pack", "file.read", ""],
  ["file.list", "file.read", ""],
  ["file.read", "file.edit", "2 change"],
  ["file.create", "file.edit", ""],
  ["git.worktree", "file.edit", ""],
  ["file.edit", "lsp.diagnostics", "3 typecheck"],
  ["file.apply_patch", "lsp.diagnostics", ""],
  ["lsp.diagnostics", "lint.run", ""],
  ["lint.run", "test.run", ""],
  ["lsp.diagnostics", "test.run", "4 test"],
  ["sandbox.exec", "test.run", ""],
  ["test.run", "qa.find", "bugs"],
  ["qa.find", "qa.fix", "fail-close"],
  ["qa.fix", "qa.retest", "gate"],
  ["qa.retest", "review.pr", ""],
  ["security.scan", "review.pr", "secrets"],
  ["skill.inject", "skill.bound", "scope"],
  ["skill.bound", "file.edit", "lane"],
  ["test.run", "test.backtest", "replay"],
  ["test.backtest", "test.fuzz", "seed"],
  ["test.fuzz", "test.verify", "∀"],
  ["test.verify", "test.pbt", "PBT"],
  ["test.pbt", "review.pr", ""],
  ["test.backtest", "review.pr", ""],
  ["test.run", "review.pr", "5 review"],
  ["review.policy", "review.pr", ""],
  ["review.security", "review.pr", ""],
  ["review.quality", "review.pr", ""],
  ["review.tests", "review.pr", ""],
  ["review.pr", "review.comment", ""],
  ["review.pr", "git.diff", "6 inspect"],
  ["git.diff", "git.commit", "7 commit"],
  ["file.read", "architecture.analyze", ""],
  ["architecture.analyze", "architecture.validate", "policy"],
  ["architecture.analyze", "consensus.commit", "quorum"],
  ["architecture.analyze", "paxos.prepare", "ballot"],
  ["paxos.prepare", "paxos.accept", "promise"],
  ["paxos.accept", "paxos.learn", "majority"],
  ["paxos.learn", "architecture.validate", ""],
  ["architecture.analyze", "bft.preprepare", "pbft"],
  ["bft.preprepare", "bft.commit", "2f+1"],
  ["bft.commit", "architecture.validate", ""],
  ["consensus.commit", "architecture.validate", ""],
  ["architecture.validate", "git.commit", ""],
  ["browser.screenshot", "test.run", ""],
];

export function toolsInUse(agentStatus: string, currentAction: string): string[] {
  const s = `${agentStatus} ${currentAction}`.toLowerCase();
  if (s.includes("conflict") || s.includes("disagree") || s.includes("not-like") || s.includes("not like")) {
    return ["message.conflict", "message.send"];
  }
  if (s.includes("boundary") || s.includes("denied") || s.includes("out of scope") || s.includes("out of lane") || s.includes("skill.bound")) {
    return ["skill.bound", "skill.inject"];
  }
  if (s.includes("parallel") || s.includes("lane") || s.includes("split")) {
    return ["swarm.split", "message.send", "message.conflict"];
  }
  if (s.includes("approv")) return ["approval.decide"];
  if (s.includes("takeover") || s.includes("take over")) return ["run.takeover"];
  if (s.includes("inject") || s.includes("skill.md") || s.includes("skill file")) {
    return ["skill.inject", "skill.bound"];
  }
  if (s.includes("security scan") || s.includes("secret") || s.includes("pan log") || s.includes(".env")) {
    return ["security.scan", "skill.bound"];
  }
  if (s.includes("bug") || s.includes("qa.find") || s.includes("fail-open") || s.includes("fail-closed") || s.includes("surgical")) {
    return ["qa.find", "qa.fix", "qa.retest"];
  }
  if (s.includes("pbt") || s.includes("hypothesis") || s.includes("fast-check") || s.includes("jqwik") || s.includes("quickcheck") || s.includes("stateful command")) {
    return ["test.pbt", "test.fuzz", "test.verify"];
  }
  if (s.includes("fuzz") || s.includes("shrink") || s.includes("invariant") || s.includes("counterexample") || s.includes("test.verify")) {
    return ["test.fuzz", "test.verify"];
  }
  if (s.includes("backtest") || s.includes("replay") || s.includes("ledger") || s.includes("double-charg")) {
    return ["test.backtest", "test.run", "git.diff"];
  }
  if (s.includes("web") || s.includes("docs.stripe") || s.includes("internet") || s.includes("idempotency key")) {
    return ["search.web", "rag.pack"];
  }
  if (s.includes("roster") || s.includes("capacity") || s.includes("headcount")) {
    return ["company.roster", "company.capacity", "company.audit"];
  }
  if (s.includes("diff") || s.includes("hunk") || s.includes("unified")) {
    return ["git.diff", "file.edit"];
  }
  if (s.includes("commit") || s.includes("push")) return ["git.commit", "git.diff"];
  if (s.includes("coverage")) return ["test.coverage", "test.run"];
  if (s.includes("test") || s.includes("idempoten")) return ["test.run", "lsp.diagnostics"];
  if (s.includes("byzantin") || s.includes("equivocat") || s.includes("pre-prepare") || s.includes("view change") || s.includes("pbft")) {
    return ["bft.preprepare", "bft.commit", "bft.viewchange"];
  }
  if (s.includes("paxos") || s.includes("duel") || s.includes("ballot") || s.includes("prepare(") || s.includes("distinguished")) {
    return ["paxos.prepare", "paxos.accept", "paxos.learn"];
  }
  if (s.includes("quorum") || s.includes("consensus") || s.includes("elect") || s.includes("policy cluster")) {
    return ["consensus.commit", "consensus.vote", "consensus.propose"];
  }
  if (s.includes("pr review") || s.includes("specialist") || (s.includes("review") && !s.includes("architect"))) {
    return ["review.pr", "review.policy", "review.security", "review.quality"];
  }
  if (s.includes("lint") || s.includes("format")) return ["lint.run", "lsp.format"];
  if (s.includes("type") || s.includes("diagnos")) return ["lsp.diagnostics"];
  if (s.includes("edit") || s.includes("patch") || s.includes("writ") || s.includes("adapter")) {
    return ["file.edit", "file.create", "file.apply_patch"];
  }
  if (s.includes("worktree")) return ["git.worktree"];
  if (s.includes("sandbox") || s.includes("exec") || s.includes("running-command")) return ["sandbox.exec", "sandbox.create"];
  if (s.includes("architect") || s.includes("hexagonal") || s.includes("violation")) {
    return ["architecture.analyze", "architecture.diagram"];
  }
  if (s.includes("retriev") || s.includes("rag") || s.includes("pack")) {
    return ["rag.plan", "search.semantic", "rag.pack", "rag.index"];
  }
  if (s.includes("read") || s.includes("inspect")) return ["file.read", "search.grep"];
  if (s.includes("plan") || s.includes("search")) {
    return ["rag.plan", "search.semantic", "rag.pack", "rag.index"];
  }
  if (s.includes("browser") || s.includes("screenshot")) return ["browser.screenshot", "browser.navigate"];
  return [];
}

/** Layered coding loop: search → read → edit → typecheck → test → review → commit. */
export function codingLoopMermaid(): string {
  return [
    "%%{init: {'flowchart': {'htmlLabels': true, 'curve': 'basis', 'nodeSpacing': 28, 'rankSpacing': 48}}}%%",
    "flowchart LR",
    "  classDef step fill:#ffffff,stroke:#0972d3,color:#16191f",
    "  classDef gate fill:#faf4d9,stroke:#8d6605,color:#16191f",
    "  classDef ok fill:#e9f7ea,stroke:#037f0c,color:#16191f",
    "  classDef review fill:#e9f2fb,stroke:#0972d3,color:#16191f",
    "  subgraph s1[\"1 · Search\"]",
    "    direction TB",
    "    grep[\"search.grep\"]:::step",
    "    glob[\"search.glob\"]:::step",
    "    web[\"search.web\"]:::step",
    "    plan[\"rag.plan\"]:::step",
    "    semantic[\"search.semantic\"]:::step",
    "    pack[\"rag.pack\"]:::step",
  ].join("\n") +
    "\n" +
    [
    "  end",
    "  subgraph s2[\"2 · Open\"]",
    "    direction TB",
    "    list[\"file.list\"]:::step",
    "    read[\"file.read\"]:::step",
    "  end",
    "  subgraph s3[\"3 · Edit\"]",
    "    direction TB",
    "    create[\"file.create\"]:::step",
    "    edit[\"file.edit\"]:::step",
    "    patch[\"file.apply_patch\"]:::step",
    "  end",
    "  subgraph s4[\"4 · Check\"]",
    "    direction TB",
    "    diag[\"lsp.diagnostics\"]:::step",
    "    lint[\"lint.run\"]:::step",
    "  end",
    "  subgraph s5[\"5 · Prove\"]",
    "    direction TB",
    "    test[\"test.run\"]:::ok",
    "    backtest[\"test.backtest\"]:::ok",
    "    fuzz[\"test.fuzz\"]:::ok",
    "    verify[\"test.verify\"]:::ok",
    "    pbt[\"test.pbt\"]:::ok",
    "    find[\"qa.find\"]:::ok",
    "    fix[\"qa.fix\"]:::ok",
    "    retest[\"qa.retest\"]:::ok",
    "    sandbox[\"sandbox.exec\"]:::step",
    "  end",
    "  subgraph s6[\"6 · Review\"]",
    "    direction TB",
    "    pr[\"review.pr\"]:::review",
    "    policy[\"review.policy\"]:::step",
    "    security[\"review.security\"]:::step",
    "    scan[\"security.scan\"]:::review",
    "    inject[\"skill.inject\"]:::step",
    "    bound[\"skill.bound\"]:::gate",
    "  end",
    "  subgraph s7[\"7 · Land\"]",
    "    direction TB",
    "    diff[\"git.diff\"]:::step",
    "    commit[\"git.commit\"]:::gate",
    "  end",
    "  subgraph arch[\"Architecture\"]",
    "    direction TB",
    "    analyze[\"architecture.analyze\"]:::step",
    "    prepare[\"paxos.prepare\"]:::gate",
    "    learn[\"paxos.learn\"]:::ok",
    "    preprepare[\"bft.preprepare\"]:::gate",
    "    bftcommit[\"bft.commit\"]:::ok",
    "    quorum[\"consensus.commit\"]:::gate",
    "    validate[\"architecture.validate\"]:::ok",
    "  end",
    "  grep --> read",
    "  glob --> read",
    "  web --> pack",
    "  plan --> semantic",
    "  semantic --> pack",
    "  pack --> read",
    "  list --> read",
    "  read --> edit",
    "  create --> edit",
    "  edit --> diag",
    "  patch --> diag",
    "  diag --> lint",
    "  lint --> test",
    "  sandbox --> test",
    "  test --> backtest",
    "  backtest --> fuzz",
    "  fuzz --> verify",
    "  verify --> pbt",
    "  pbt --> pr",
    "  test --> find",
    "  find --> fix",
    "  fix --> retest",
    "  retest --> pr",
    "  backtest --> pr",
    "  test --> pr",
    "  policy --> pr",
    "  security --> pr",
    "  scan --> pr",
    "  inject --> bound",
    "  bound --> edit",
    "  pr --> diff",
    "  diff --> commit",
    "  read --> analyze",
    "  analyze --> prepare",
    "  prepare --> learn",
    "  learn --> validate",
    "  analyze --> preprepare",
    "  preprepare --> bftcommit",
    "  bftcommit --> validate",
    "  analyze --> quorum",
    "  quorum --> validate",
    "  validate --> commit",
  ].join("\n");
}
