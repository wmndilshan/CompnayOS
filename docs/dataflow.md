# Agentic Company OS — Dataflow

## Persistence vs streams

| Channel | Use |
|---|---|
| PostgreSQL | Source of truth: companies, agents, tasks, workflow definitions/runs, skills, messages, approvals, artifacts, audit |
| Application poll / broadcast | Agent status, workflow node state, approvals, mailbox |
| SSE / WebSocket (port) | LLM tokens, terminal stdout, build/test logs |
| Yjs (port) | Collaborative editor presence |
| Object storage (port) | Large artifacts; metadata stays in Postgres |

Do not turn every runtime event into a row. Persist **state transitions**. Stream **bytes**.

## Agent status

```
Agent runtime
 → persist important status
 → control plane snapshot
 → console StatusIndicator
```

Statuses: `offline idle queued planning reading editing running-command testing reviewing waiting waiting-for-input waiting-for-approval blocked paused failed completed`.

## Workflow execution

```
Manual / event trigger
 → WorkflowRun (queued)
 → node queued → running → (waiting | succeeded | failed)
 → on Agent node: AgentRun + LangGraph-shaped loop
 → on Approval node: ApprovalRequest, run pauses
 → human decision
 → resume
 → tests / architecture validation
 → run succeeded, task completed, audit closed
```

React Flow is a projection of `WorkflowDefinition`. Node run state is overlaid at execution time.

## Messaging (non-interrupting)

```
Human or agent
 → persist message
 → agent mailbox
 → interrupt policy
      LOW      → next heartbeat
      NORMAL   → after current step
      HIGH     → next safe checkpoint
      URGENT   → controlled interrupt
 → context compiler includes the message
```

Safe checkpoints: after plan, file read, atomic patch, command, tests, before commit, before deploy.

Shown in the UI as structured collaboration, never hidden chain-of-thought.

## Skill compilation

```
Task starts
 → Skill resolver (platform → org → company → dept → team → project → repo → agent → task)
 → conflict detector (never silent override of higher safety)
 → policy compiler
 → relevant context only
 → agent runtime
```

A skill is a package (`SKILL.md`, manifest, rules, schemas, validators), not a prompt dump.

## MCP / tools

```
Agent tool selection
 → internal tool registry
 → permission gateway (risk LOW/MEDIUM/HIGH/CRITICAL)
 → approval if required
 → MCP adapter or native tool
 → audit
 → observe
```

## Coding

```
Inspect repo
 → search + read (exact tools) and semantic retrieval
 → isolated candidate patch
 → parse / type validation
 → Monaco diff preview
 → approval / policy
 → atomic apply to worktree
 → tests
 → commit proposal (no silent remote push)
```

## First vertical slice

Human (or seeded demo) creates company → project → repository → backend agent → assigns backend-design skill → task “Refactor payment module architecture.” → publishes workflow:

```
Manual trigger
 → Backend agent (analyze)
 → Architecture analysis
 → Human approval
 → Implement (patch)
 → Run tests
 → Architecture validation
 → Complete
```

Every arrow persists, audits, and is visible in the console.
