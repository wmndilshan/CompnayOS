# Workflow engine

React Flow serializes to `WorkflowDefinition`. The engine executes that contract, not the canvas JSON.

## Studio

The workflow studio is a visual builder (n8n / Zapier shape):

- Drag nodes from the palette onto the canvas, or click to drop.
- Connect handles. Condition nodes expose **yes** / **no**.
- Inspector binds configuration and `credentialId`.
- Builder chat compiles a sentence into a graph (Grok when available; local templates otherwise).
- Run overlays node states. Approvals pause at a checkpoint. Take-control still works on the payment slice.

## Runs

queued → running → waiting-for-approval → succeeded | failed | cancelled | paused.

Generic graphs (Slack, invoice, incident, deploy gate) tick through `tickGenericNode`. The payments hexagonal slice keeps its original specialized path.

## Credentials

`CredentialVaultPort` seals fields with AES-256-GCM. Audit logs and model prompts receive name + last 4 only. Nodes never store plaintext.

## Templates

Payment architecture refactor, incident response, invoice collection, new hire, production deploy gate, change-request pipeline.
