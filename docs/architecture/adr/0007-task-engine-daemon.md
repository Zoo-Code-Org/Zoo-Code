# ADR-0007: One task kernel, two hosts, and AHP clients

## Status

Proposed (2026-12-17). Decider: @edelauna, core maintainer. The context, prototype findings, rollout, and phases are in the tech brief, which is the description of the pull request that adds this ADR. This ADR is the only record of the decisions and the alternatives. It states rules, not mechanisms. Each phase settles the mechanisms of its own work. Number 0006 is used by `0006-prompt-cache-ttl-program.md` in PR #2264.

The decisions come in two parts that can be approved separately:

- **Part A, the daemon:** every decision and alternative not marked "Part B".
- **Part B, the browser host:** every item marked "Part B". Part B depends on Part A.

This ADR records 14 related decisions in one place so that reviewers can judge them together. After review, parts of it may move to separate ADRs.

## Context

Each VS Code window starts its own extension host, and each extension host runs a full copy of Zoo. The JetBrains plugin emulates a VS Code extension host to run the same code. Zoo is open source and self-hosted. It has no backend service.

The brief describes the problems in full. In short:

- A task can be acted on by two extension hosts. The lifecycle program fixes these cases by hand (`LIFE-GAP-001`, the cross-host part of `-004`, `-014`, and `-020`).
- Each window starts its own stdio MCP servers, and windows race to refresh the same MCP OAuth token.
- Remote clients (#156, #650, #2013) and ACP clients (#2829) have no single process to connect to.
- Zoo cannot run in VS Code for the Web (vscode.dev, github.dev), because it needs Node.

Terms used below:

- **AHP** (Agent Host Protocol, [microsoft/agent-host-protocol](https://github.com/microsoft/agent-host-protocol)): a JSON-RPC protocol in which one host owns session state and many clients subscribe to it. VS Code uses it for its own Agent Host.
- **ACP** (Agent Client Protocol): a protocol for one editor talking to one agent. JetBrains AI Assistant and Zed support it.
- **Kernel**: the code that runs a task: the turn loop, the run-state reducers, the AHP reducers, the journal, the run queue, and the tool contracts.
- **Host**: a process that runs the kernel and owns tasks.
- **Client**: anything that shows or controls a task over AHP: a VS Code window, a JetBrains window, a phone, or a chat adapter.
- **Journal**: the append-only record of a task, in sequence order.
- **Engine**: the code that runs tasks: `legacy` (today's `Task` and `ClineProvider`), `kernel` (this ADR, in the daemon), or `browser` (Part B).
- **Owner**: the one engine allowed to run a task at a given time.
- **Client tool**: a tool that an IDE client contributes and runs on behalf of the owner, because only that client can reach the API it needs.
- **ADR-0003 generation check**: the attempt generation from [ADR-0003](./0003-attempt-generation.md). It rejects a stale completion and a stale pending-action settlement from an older attempt. It does not check other writes.
- **Input**: anything a client sends into a turn: a prompt, a queued message, an approval, or an answer to an ask.
- **`LIFE-GAP-nnn`**: an entry in the [task lifecycle gap report](../task-lifecycle-gap-report.md). **P1 to P8**: the workstreams in the [remediation blocks](../task-lifecycle-remediation-blocks.md).
- **Review models**: TLA+ models that checked the ownership, step class, and shutdown rules during design review. Phase 1 adds them to `docs/architecture/tla/`.

## Decision

In short:

1. One kernel bundle reaches the outside only through ports.
2. Two hosts run it: a daemon (Part A) and the VS Code for the Web extension host (Part B). There is no backend.
3. The journal is the only write. Everything else is a projection of it.
4. Each tool is replayable, idempotent, or at most once, and recovery follows that class.
5. One engine owns each task. Ownership changes only by handover from a live owner, or by takeover from a dead daemon when a revert removes a task's kind from the flip set.
6. One daemon runs per storage path, with protected registration and defined upgrade and downgrade.
7. The daemon assigns each client its role. A session acts with the authority of its lowest input.
8. The daemon, not the client, supplies each session's workspace, environment, and trust.
9. Zoo never writes a secret that it holds to the journal.
10. Idle shutdown and upgrade use one drain.
11. Each tool runs in the daemon, the browser host, or an IDE client, as listed.
12. VS Code, JetBrains, and ACP editors are clients of the daemon.
13. The kernel runs in shadow first, then flip PRs add each kind of task to the build's flip set. Rollback is a revert of a flip PR, and tasks of a removed kind return to the legacy engine.
14. The kernel and the daemon load no native modules.

### 1. One kernel with ports

The kernel reaches the outside only through ports: the journal, the owner lock, the client transport, tool execution, secrets, and model calls. Each host implements the ports with its own platform features.

Part B: the kernel imports no Node built-ins, so the same bundle runs in both hosts.

### 2. Hosts and remote access

- **Daemon.** One process per user and storage path, on the machine where the work is: the desktop, a remote extension host, a Codespace, or a user's server. VS Code and JetBrains have different storage paths, so each runs its own daemon.
- **Browser host (Part B).** The kernel inside the VS Code for the Web extension host. One tab per workspace owns the tasks, and the other tabs are clients. It accepts no remote connections.
    - Browser storage is best effort, so the host offers export of a task, and it encrypts stored secrets with a passphrase.
    - It trusts the other web extensions that share its origin.
    - Alternatives considered: requesting persistent storage (rejected: the API is not available in the extension host), and keeping tasks only in `globalStorageUri` (rejected: it does not support the random-access writes that the journal needs).

No Zoo backend exists. Each place the user works maps to one owner:

| Where the user works                                  | Owner                        | How clients connect                       |
| ----------------------------------------------------- | ---------------------------- | ----------------------------------------- |
| Desktop VS Code or JetBrains                          | That editor's local daemon   | Loopback, `ide` role                      |
| SSH, WSL, dev containers, Codespaces, a user's server | Daemon on that machine       | The editor's connection, or a user tunnel |
| vscode.dev, github.dev (Part B)                       | Leader tab for the workspace | Between tabs                              |
| Phone, another machine, chat adapters                 | A daemon                     | The user's own tunnel, `remote` role      |
| JetBrains AI Assistant, Zed                           | A daemon                     | The ACP adapter, `acp` role               |

- The daemon listens on the loopback address only.
- A remote client reaches the daemon only through an encrypted tunnel or TLS. A token never crosses a network in clear text.
- Remote access needs a daemon that an IDE client started and gave workspaces and secrets to. After a restart, a user must open an IDE window again.

VS Code's Agents window is not a supported client. It sends its connection token in the URL, and a URL token can leak through tunnel and proxy logs.

- Alternatives considered: a URL token with the `remote` role (rejected: a leaked token could approve edits until revoked), and a URL token on loopback only (rejected: it adds little, because the Zoo webview already serves local users).
- Revisit when VS Code can authenticate a remote agent host with a header or a single-use ticket.

### 3. The journal is the only write

- The owner appends every state change to the journal, and acts on it only after a durable commit. Part B: durability in the browser is best effort.
- Everything else, including the history record, the legacy message files, and the AHP actions, is a projection of the journal. A projection can be applied again without a duplicate.
- A kernel task is stored where releases that predate this ADR do not read, so they cannot write a task that the kernel owns. Releases with the ownership guard list those tasks in history.
    - Alternatives considered: the legacy task folder, protected only by the guard (rejected: a release without the guard could write a task that the daemon owns).
- An approval is a request to the owner, which checks and journals it. No client writes task state directly. An approval expires.

### 4. Step classes and side effects

Each tool declares one class:

| Class        | Examples                                                 | On recovery after a crash                                                         |
| ------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Replayable   | Model call                                               | Runs again. Partial output is discarded.                                          |
| Idempotent   | File edit with content hashes                            | Completes or applies from the file's content. Any other content goes to the user. |
| At most once | `execute_command`, MCP tool call, an edit without hashes | An intent is journaled before the side effect. With no result, the user decides.  |

The kernel never runs an at-most-once step again by itself. It retries nothing automatically unless a replayable or idempotent tool opts in. An external save during a file edit can still be lost.

### 5. Task ownership

- Each task records its owning engine, `legacy` or `kernel` (Part B adds `browser`), and its origin, `ide` or `acp`.
- **The guard.** Every write and delete checks the writer against the record on disk, under the record's lock. A write from an engine that does not own the task is rejected.
- A child task gets its parent's engine and origin. A parent and its linked children change engine as one group, and no engine runs a split group.
- **Ownership changes in two cases only, both from `kernel` to `legacy`:**
    - **Handover.** A live owner closes the task to new input, ends its runs as `interrupted`, completes the projections, then transfers the task.
    - **Takeover after a revert.** When a task's kind is not in the build's flip set (decision 13) and the daemon is proven dead, the legacy engine completes the projections from the journal and transfers the task. ACP tasks are never taken over.
- The kernel never takes a `legacy` task. When the user resumes one whose kind is in the flip set, the kernel starts a new task from its history.
    - A legacy task continues in the kernel at most once, and not while the legacy engine runs it. The original then becomes read-only. A release without the guard can still continue the original as a separate task.
    - The new task keeps the session authority of the original (decision 7). The history shows one continued task.
- A task never moves live between engines or hosts.

The review models `EngineOwner`, `DelegOwner`, and `Takeover` cover these rules.

### 6. One daemon per storage path

- The daemon is keyed by the storage path, so stable and nightly builds share one.
- Only a window that runs the installed build can replace a daemon from another build, in either direction. It asks the old daemon to drain. A daemon that does not exit is stopped only after the user agrees, and counts as a crash for recovery.
- Clients find the daemon through a registration file that only the current user can read. A client refuses a file that others can access, and checks liveness with an authenticated request.

### 7. Client identity and authority

The daemon identifies each connection and gives it the role of the token it presents. A client never declares its role.

| Role     | Who                                               | Can do                                                                                                               |
| -------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ide`    | VS Code and JetBrains windows on the same machine | Register workspaces, set trust, create sessions, start turns, approve any tool, widen the remote set                 |
| `acp`    | The ACP adapter                                   | Create sessions in trusted registered workspaces, and approve tools in them. It cannot set trust or add MCP servers. |
| `remote` | Paired devices, tunnels, chat adapters            | Send inputs in existing sessions. Approve only tools in the session's remote set.                                    |

- Roles are not an operating-system boundary. A local process of the same user can read the tokens, as it can attack today's extension host.
- **Session authority.**
    - A session has the lowest authority among the inputs it has received. `remote` is below `acp` and `ide`, which are equal.
    - The drop is permanent, because the input stays in the model's context. Only an explicit `ide` action raises it again.
    - A child inherits its parent's authority, and a child's result can lower the parent's.
    - With `remote` authority, a tool outside the session's remote set needs an `ide` approval, whatever the auto-approval settings say.
    - The default remote set is read-only tools inside the workspace that honor `.rooignore`, and answers to questions. An `ide` client can widen it for one session.
    - The legacy engine enforces the same limits on a `remote` authority task that returns from the kernel.
    - Text that the model reads from files or tools can still carry instructions, as it can today.
    - Alternatives considered for the default: read-only tools plus edits with a preview (rejected: a remote approver could confirm an edit to an executable path), and an empty set (rejected: a remote client could not follow a task's progress).
- **Tokens.**
    - A user pairs each remote device from an IDE client with a short-lived, single-use code with limited attempts. The device gets its own token.
    - The daemon stores only token hashes, and checks the origin of browser connections. Zoo never puts a token in a URL or a synced setting.
    - Revocation ends the device's open connections and access at once. Work already accepted continues with `remote` authority.
    - Alternatives considered for pairing: copying the token to the device (rejected: a long-lived secret passes through the clipboard), and an OAuth device flow (rejected: it needs an authorization server).
- Each approval binds to the exact tool payload.

### 8. Session context comes from the daemon

- A session's working directories must be inside a workspace that an IDE client registered.
- The `ide` client that registers a workspace supplies its environment, which is the one Zoo's commands use today. Other roles cannot send environment variables.
- The daemon holds environments in memory only. After a restart, a run waits for its workspace to register again. If the environment changed, the run ends as `interrupted`.
- The daemon builds every child environment from that input, so nothing leaks from the daemon's own environment or from another workspace.
- MCP server instances are shared only between sessions with the same configuration and environment. The daemon stops servers that a previous daemon left behind.
- Project MCP servers, commands, and edits run only in trusted workspaces.
- Alternatives considered: always resolving the login shell (rejected: an editor started from a terminal would lose that terminal's environment), and reading the Windows registry (rejected: it misses variables of the process that started VS Code).

### 9. Secrets

- Zoo never writes a secret that it holds, such as a provider key or an MCP token, to the journal. The journal stores a reference.
- This does not cover a secret that a tool prints. Tool results are stored and sent to clients as today.
- The daemon keeps secrets in memory only. A recovered run waits until an IDE client sends the secret again.

### 10. Lifetime

- The daemon stays up while a run is active. A run that waits for the user is durable and does not count.
- The daemon also stays up while a paired device exists, so it can hold secrets for a long time without an IDE window.
    - Alternatives considered: a service unit or an on-demand launcher (rejected: a new daemon has no secrets or environment until an IDE client connects).
- Idle shutdown and upgrade use one drain: stop new steps, let running steps finish or mark them `interrupted`, hand over tasks that the next build does not run (decision 13), then exit.

The review models `IdleExit` and `IdleDrain` cover these rules.

### 11. Where tools run

| Tools                                                                                                                                | Daemon                                                                                         | Browser host (Part B)                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `read_file`, `list_files`, `search_files`, `read_command_output`, `update_todo_list`, skills, `switch_mode`, `ask_followup_question` | Daemon                                                                                         | Browser host (`workspace.fs`, and `findFiles` with a JavaScript grep) |
| `write_to_file`, `apply_diff`, `apply_patch`, `edit`, `search_replace`                                                               | Daemon writes the file after the client confirms the preview (`edits` on `chat/toolCallReady`) | Same, through `workspace.fs`                                          |
| `execute_command`                                                                                                                    | Daemon, with `execa` (inline terminal)                                                         | Not available. Use an HTTP MCP server that allows CORS                |
| `execute_command` in an IDE terminal, and diagnostics after an edit                                                                  | Client tool from the IDE client that has the workspace open                                    | Not available                                                         |
| Stdio MCP servers                                                                                                                    | Daemon (decision 8)                                                                            | Not available                                                         |
| Stdio MCP servers that must run on the user's machine when the daemon is remote                                                      | Client tool from the IDE client                                                                | Not available                                                         |
| HTTP MCP servers                                                                                                                     | Daemon                                                                                         | Browser host, if the server allows CORS                               |

A client tool follows the step classes of decision 4. If its client disconnects, an at-most-once call has an unknown outcome, and the user decides.

### 12. Editors

- **VS Code**: the Zoo webview is an AHP client. The window contributes VS Code-only tools as client tools.
- **JetBrains**: the plugin starts the daemon with the Node runtime it already downloads. It shows the Zoo webview in JCEF as an AHP client and contributes JetBrains tools in Kotlin through the AHP Kotlin SDK. This replaces the emulated extension host.
- **ACP**: an adapter on the daemon serves ACP clients with the `acp` role.

### 13. Migration

The kernel replaces the legacy engine in the same way as the [run-state kernel tickets](../task-lifecycle-run-state-kernel-tickets.md): shadow first, then small flip PRs, with no user setting and no runtime switch.

- **Shadow.** In pre-release, development, and test builds, the kernel processes the legacy engine's events with no side effects, and reports any difference in the turn loop and the projections. A flip lands only after a clean pre-release window.
- **Flips.** Each build has a compile-time set of kinds of task that run in the kernel. A flip PR adds one kind, for new tasks only.
- **Rollback.** A revert of the flip PR removes the kind. Its `ide` tasks return to the legacy engine by handover or takeover (decision 5).
    - The legacy engine resumes them from the projections. It reports each call with an unknown outcome and waits for the user, and it never auto-approves at-most-once tools for that task again.
    - Input that no turn used is kept and marked as not sent.
    - The code that rollback needs ships before the first flip, and a revert does not remove it.
- **ACP** has no legacy engine, so its tasks always run in the kernel. Its rollback is a revert of the adapter.
- **JetBrains** has no legacy engine after it moves to the daemon. Its rollback is the previous plugin version.
- **Downgrade.** A release without the ownership guard does not show or write kernel tasks, and they appear again after an upgrade. A task that already returned to the legacy engine is a normal task there, without its session authority.

### 14. No native modules

The kernel and the daemon load no native modules and no build tooling at runtime. Operating-system tools are allowed.

## Consequences

- One process owns each task. The cross-host lifecycle cases go away. The ADR-0003 generation check stays inside a host, to reject stale completions and settlements from an older attempt.
- Ownership, step classes, approvals, and shutdown follow rules that the review models check.
- Ownership changes only by handover from a live owner, or by takeover from a dead daemon when a revert removes a task's kind from the flip set.
- No runtime switch exists. Rolling back the kernel needs a release with the flip reverted.
- The JetBrains plugin stops emulating VS Code.
- `engines.vscode` rises to at least `^1.101.0`, because `node:sqlite` needs Node 22.13 or later.
- Part B: Zoo runs in VS Code for the Web with fewer tools. A task there stops with its last tab and is not reachable remotely.
- New work: the kernel journal, the daemon host, roles and pairing, session authority, the shadow comparison, the environment resolver, the ownership guard, the separate task store, the legacy projections and authority check, and the editor clients.

## Alternatives considered

| Option                                                                  | Decision                  | Reason                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Do nothing: finish the lifecycle remediation                            | Rejected as the end state | It keeps one engine per window and fixes the cross-host cases by hand. It does not give remote access, one engine for JetBrains, or web support. Under this ADR, the same blocks remain except the cross-host parts of four gaps.                                                                                                                                 |
| A kernel in every window, with a lease per task                         | Rejected                  | Several processes would share each task's journal and approvals, so the design would need cross-process leases and routing again. Each window would still start its own MCP servers, remote and ACP clients would still have no single endpoint, and the JetBrains emulation would stay.                                                                          |
| Workflow SDK (`vercel/workflow`) as the engine                          | Rejected                  | Its defaults conflict with decision 4: it retries a failed step three times, and it can start a step body before the start event commits. In a shared extension host, its process global collides with other extensions, which a prototype confirmed. That point does not apply inside the daemon. For Part B, its core imports `node:vm` and `node:async_hooks`. |
| PilotSwarm                                                              | Rejected                  | It replaces Zoo's loop with the Copilot SDK, so every provider would need a translation proxy. Its `@github/copilot` dependency is not MIT.                                                                                                                                                                                                                       |
| duroxide (the runtime under PilotSwarm)                                 | Rejected                  | It keeps Zoo's loop and providers, but it is a native module (decision 14) with no Windows build listed, and it cannot run in the browser host. It is in preview. The kernel's journal gives the same record-and-replay recovery.                                                                                                                                 |
| Hermes Agent                                                            | Rejected as the engine    | It runs its own tools in Python, so Zoo would become a viewer.                                                                                                                                                                                                                                                                                                    |
| Cloudflare Workflows or a Durable Object per task                       | Rejected                  | It needs a hosted service, and Zoo has no backend. Steps in workerd cannot reach the host file system or processes.                                                                                                                                                                                                                                               |
| Live handoff between hosts with epoch fencing over Durable Streams      | Rejected                  | It needs a relay service. VS Code, Claude Code, and Codex all fork instead of moving a live session.                                                                                                                                                                                                                                                              |
| A local-first sync engine (Electric, LiveStore, Turso, Zero, PowerSync) | Rejected                  | They sync rows or documents. None has one owner per task. LiveStore is pre-1.0 with an open ordering bug.                                                                                                                                                                                                                                                         |
| Part B: WebContainers, BrowserPod, or CheerpX for browser tools         | Rejected                  | They need the page's main thread, not the extension host worker. Their licences need payment or attribution, or load the runtime from a vendor CDN.                                                                                                                                                                                                               |
| Part B: a shell written in JavaScript, such as just-bash                | Rejected                  | It has no binaries, so it cannot run `git`, package managers, or tests. Its file and text commands repeat the read, search, and edit tools. Command execution in Part B goes through an HTTP MCP server.                                                                                                                                                          |
| Run inside VS Code's own Agent Host                                     | Not possible today        | No extension API exists (microsoft/vscode#325827). The daemon speaks AHP, so it can become an adapter there if the API ships.                                                                                                                                                                                                                                     |
