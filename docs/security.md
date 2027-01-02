# Security

Authorization lives in the control plane, not in the UI. Five questions are kept
apart, and each has its own place in the code:

| Question | Answered by |
|---|---|
| Who is calling? | The session (`src/lib/auth`), a real sign-in. No identifier in a request ever says who the caller is. |
| Which organization's data? | `transport/access.ts`: every server function names the record it touches, and the caller needs a membership in that record's organization. A foreign record answers 404, as a missing one does. |
| May this person do that? | The membership role (`domain/membership.ts`). Owners are the Human Authority Root. |
| May this agent do that to that agent? | The authority engine (`authority-gate.ts`): reporting line and level. |
| May this tool run now? | The permission gateway, policies and approvals, for every call. |

- Agents have no sessions and cannot call server functions. They act only through tool calls, with the identity of their run.
- HIGH and CRITICAL tools need an approval by a person who may give it. An approval belongs to one exact input and expires. Agents cannot approve.
- The control plane and the worker share a token. A worker that other machines can reach refuses to start without `EXECUTION_RUNTIME_TOKEN`; one on this machine keeps a private token file.
- The first owner needs `COMPANYOS_SETUP_CODE`, so an open sign-up page does not hand out a new installation.
- Provider keys are read when a model is called. They reach neither prompts nor sandboxes; known secret formats and this server's own secrets are removed from tool results.
- File content, tool output and messages from other agents reach a model marked as data. That lowers the risk of a model following them; what stops the harm is that every effect still passes the checks above.
- Audit events record actions, never secret values.
- Approving a patch, putting it on a local branch, publishing it and merging it are four decisions, each by a person with the right to it and each bound to the exact commit. No tool of an agent reaches any of them.
- The GitHub token is a stored credential. It is opened in the control plane for one request at a time and goes to the configured API address only; the worker and the sandboxes never have it. Give it one repository, with contents and pull requests to write and checks and commit statuses to read.

`scripts/verify-trust-boundary.ts` attacks a running server over HTTP: no session, foreign organization, too small a role, a named foreign actor, a second decision on an approval, a call to the worker without its token.

## Credentials that are in a repository

People commit secrets by mistake. An agent that reads such a file must not pass them on.

| Where | What happens |
|---|---|
| A mission starts | The worktree is searched for known forms and for files such as `.env`. The audit log names the places and kinds (`secrets.found`), never values, or says that the search failed (`secrets.not_checked`) |
| A model is asked | In every message and every tool argument, what looks like a credential becomes `[hidden: kind]` |
| A tool result, log or audit entry is stored | The same |
| An agent finishes | A patch that adds a credential is refused, with the file and kind |
| A terminal ends | The audit log has who, when, the outcome, and how many lines and bytes were typed and shown. Not what: that can be a password |
| Packages are installed | The only way out is a proxy to the registries the operator allowed: no other host, address, port or direct connection |

Known forms are private keys, the key formats of common services, signed tokens, passwords in addresses and values assigned to names like `API_KEY`. What this does **not** do:

- A secret without such a form is not recognised, nor one that a program has encoded or split. A program in the worktree can read whatever is committed there and print it so.
- The proxy to the registries sees host names, not content. Whoever may have packages installed can put text into the name of a package, and the registry learns it. That is why an agent's installs need a person's approval.
- On this machine values stay readable to the owner: in the repository, in the worker's record store (`records.sqlite3`, mode 0600) and in stored patches.

So replace a committed credential; do not rely on its being hidden.

## The credential key

Stored credentials are sealed (AES-256-GCM) with a key that is not in the database, and each seal names its row, so a secret moved to another company's row does not open.

| Where the key comes from | When |
|---|---|
| `COMPANYOS_CREDENTIAL_KEY` | any installation; 64 hexadecimal characters (`openssl rand -hex 32`) |
| `COMPANYOS_CREDENTIAL_KEY_FILE` | any installation; one key a line, the current one first, readable by its owner only |
| `~/.config/companyos/credential.key`, made on first use | only with the embedded database |

With `DATABASE_URL` and no key, credentials do not work: nothing is stored or opened with a weaker default.

- **Back up the key apart from the database.** Without it the stored credentials are lost; with both in one place it protects nothing.
- **Rotate:** set the new key and put the old one in `COMPANYOS_CREDENTIAL_KEY_OLD` (or on the second line of the file), then restart. Everything is sealed again at the start; remove the old key after that.
- **Installations from before this:** at the first start the credentials are sealed again and the key is deleted from the database. Older backups, and the database's own log until it is overwritten, still hold the old key. Replace the credentials that were stored then.

## Known limits

- The credential key guards against a leaked database or backup, not against someone who controls the server process or reads the key.
- Whoever may govern a repository decides where its work is published, and so who outside can read it.
- An authority policy can be replaced but not deleted.
- Sessions survive a restart only with a fixed `BETTER_AUTH_SECRET`.
