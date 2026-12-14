# Security

Authorization lives in the control plane, not in the UI.

- Every tool call hits the permission gateway (`LOW | MEDIUM | HIGH | CRITICAL`).
- HIGH/CRITICAL require a persisted approval. Agents cannot self-approve.
- MCP and A2A adapters sit behind the same gateway.
- Sandbox adapters must not inherit the host filesystem or the process environment.
- Audit events record actions, never secret values.
- Model prompts receive compiled skill context, never credentials.
