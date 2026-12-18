# ADR-0007: One task kernel, two hosts, and AHP clients

## Status

Proposed (2026-12-17). Decider: @edelauna, core maintainer. The context, prototype findings, rollout, and phases are in the tech brief, which is the description of the pull request that adds this ADR. This ADR is the only record of the decisions and the alternatives. Number 0006 is used by `0006-prompt-cache-ttl-program.md` in PR #2264.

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
- **Review models**: TLA+ models that checked these rules during design review. Each model fails without its rule and passes with it. Phase 1 adds them to `docs/architecture/tla/`.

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
9. Secrets never enter the journal.
10. Idle shutdown and upgrade use one drain.
11. Each tool runs in the daemon, the browser host, or an IDE client, as listed.
12. VS Code, JetBrains, and ACP editors are clients of the daemon.
13. The kernel runs in shadow first, then flip PRs add each kind of task to the build's flip set. Rollback is a revert of a flip PR, and tasks of a removed kind return to the legacy engine.
14. The kernel and the daemon load no native modules.

### 1. One kernel with ports

The kernel reaches the outside only through these ports:

| Port                                                                           | Daemon                                      | Browser host (Part B)                                              |
| ------------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------ |
| `JournalStore`                                                                 | `node:sqlite`                               | IndexedDB through `idb`                                            |
| `OwnerLock`                                                                    | Exclusive SQLite transaction on a lock file | Web Locks (`navigator.locks`)                                      |
| `Transport`                                                                    | WebSocket                                   | `BroadcastChannel` between tabs                                    |
| `Executor` with capabilities (`WorkspaceFs`, `CommandRunner`, `Search`, `Mcp`) | `worker_threads` pool                       | Nested Web Worker pool                                             |
| `Secrets`                                                                      | Pushed by clients, held in memory           | In memory, or encrypted in IndexedDB with a passphrase (WebCrypto) |
| `ModelTransport`                                                               | `fetch`                                     | `fetch` to providers that allow CORS                               |

Part B: the kernel imports no Node built-ins, so the same bundle runs in both hosts.

### 2. Hosts and remote access

- **Daemon.** A Node process, one per user and storage path. It runs on the desktop, in a remote extension host (SSH, WSL, dev containers), in Codespaces, and on any server the user runs. Every client that shares its storage path connects to it. VS Code and JetBrains have different storage paths, so each runs its own daemon on the same machine.
- **Browser host (Part B).** The kernel inside the VS Code for the Web extension host. One tab per workspace is the leader and owns the tasks. The other tabs are clients. A task stops when the last tab for its workspace closes, and it resumes from the journal when a tab opens again. The browser host accepts no remote connections.
    - Part B storage is per workspace and best effort. In the extension host, `navigator.storage.persist()` is not available, and other web extensions in the same workspace share the origin. These are assumptions from VS Code's source and a local test harness. Phase 9b measures them on vscode.dev and github.dev. The browser host therefore does not depend on a quota or on persistence. It offers export of a task bundle into the workspace, and it encrypts secrets with a passphrase.
    - Part B trusts the other web extensions that share the origin. It does not detect a change that they make to the journal. On desktop, an extension can already change task files, because the extension host has the permissions of VS Code.
    - Alternatives considered: requesting persistent storage (rejected: the API is not available in the extension host), and keeping tasks only in `globalStorageUri` (rejected: it does not support the random-access writes that the journal needs).

No Zoo backend exists. Each place the user works maps to one owner:

| Where the user works                                  | Owner                        | How clients connect                                                                        |
| ----------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| Desktop VS Code or JetBrains                          | That editor's local daemon   | Loopback WebSocket, `ide` role                                                             |
| SSH, WSL, dev containers, Codespaces, a user's server | Daemon on that machine       | The editor's remote connection, or the user's own tunnel                                   |
| vscode.dev, github.dev (Part B)                       | Leader tab for the workspace | `BroadcastChannel` between tabs                                                            |
| Phone, another machine, chat adapters                 | A daemon                     | The user's own tunnel (SSH, Tailscale, cloudflared, or VS Code dev tunnels), `remote` role |
| JetBrains AI Assistant, Zed                           | A daemon                     | The ACP adapter, `acp` role                                                                |

- The daemon listens on the loopback address only.
- A remote client reaches the daemon only through an encrypted tunnel or TLS. A client never sends a token over plain HTTP or WebSocket across a network. Only the last hop, from the tunnel endpoint to the loopback address on the daemon's machine, can be plain.
- Remote access needs a daemon that an IDE client started and gave workspaces and secrets to (decisions 8 to 10). After a daemon or machine restart, a user must open an IDE window again.

VS Code's Agents window is not a supported client. It sends its connection token in the WebSocket URL, and a URL token can leak through tunnel and proxy logs.

- Alternatives considered: a URL token with the `remote` role (rejected: a leaked token could approve edits until revoked), and a URL token accepted on loopback only (rejected: it adds little, because the Zoo webview already serves local users).
- Revisit when VS Code can authenticate a remote agent host with a header or a single-use ticket.

### 3. The journal is the only write

- The owner appends every state change to the journal: a request, an input, a step start, an intent, a step result, an approval, or a completion.
- A journal append returns only after a durable commit. In SQLite this is `synchronous = FULL`.
- Part B: in IndexedDB, an append uses `durability: "strict"` and returns only on the transaction's `complete` event. Browsers treat `strict` as a hint, so durability in the browser host is best effort. A browser crash or power loss can lose the last intent entry, and the at-most-once rule in decision 4 holds only for entries that survived.
- AHP actions and the `history_item.json` record are projections of the journal. The owner writes them only after the journal append commits.
- For a task with `origin` `ide`, the legacy message files `ui_messages.json` and `api_conversation_history.json` are also projections. The legacy engine needs both to resume a task.
- Each projection write carries the key `(taskId, journalSeq)`. A projection ignores a write with a key it has already applied. That key is how the host drops duplicates.
- An approval is a request to the owner. The owner checks it, appends it to the journal, then replies and sends the AHP action. No client writes task state directly.
- An approval is valid until its expiry. On recovery, a journaled approval for a step with no intent entry is void if it has expired. The owner then asks again.

### 4. Step classes and side effects

Each tool declares one class:

| Class        | Examples                                                 | On recovery after a crash                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Replayable   | Model call                                               | Runs again. Partial output is not journaled. Clients get a reset event and discard the partial text.                                                                                                                                                                                                                                                                            |
| Idempotent   | File edit with content hashes                            | The step records the expected hash before and after the edit. If the file has the "after" hash, the edit already applied and the step completes. If it has the "before" hash, the edit applies. The host checks the hash again immediately before the write. Any other content is a conflict for the user. An external save between that check and the write can still be lost. |
| At most once | `execute_command`, MCP tool call, an edit without hashes | The step appends a durable `intent` entry before the side effect. On recovery, an `intent` with no result becomes `interrupted`. The kernel does not run it again. The user decides.                                                                                                                                                                                            |

The kernel retries nothing automatically. A tool may opt in to retries only if it is replayable or idempotent.

The review model `StepClasses` checks the at-most-once rule: it fails if the side effect runs before the intent, or if the intent commit is not durable. `IdempotentEdit` checks the hash rule: it fails if an "after" hash counts as a conflict, or if the edit writes without a hash check.

### 5. Task ownership

- Each task record has an `engine` field: `legacy` or `kernel` (Part B adds `browser`). It also has an `origin` field, `ide` or `acp`, for the kind of client that created it. It sits beside the attempt generation of [ADR-0003](./0003-attempt-generation.md).
- **The guard.**
    - `TaskHistoryStore` receives the writing engine when it is constructed.
    - Every write checks `engine` against the record on disk, inside the locked merge of `safeWriteJson`. The in-memory cache is not used for this check.
    - The check covers `upsert`, `upsertCore` (also when reconciliation passes `skipTransitionCheck`), each file of `atomicUpdatePair`, and the repair-intent writes.
    - `delete` and `deleteMany` read the record under its lock first, then apply the same check.
    - A write from an engine that does not own the record is rejected.
- `transferOwner(taskId, from, to)` is the only way to change `engine`. It also checks `from` against the record on disk under the lock.
- **Pair writes.** A pair write needs the writer to own both records. The pair is not atomic across processes: each file has its own lock. If the second write is rejected, the ADR-0005 roll-forward rules apply.
- **Linked tasks.** A parent and its linked children change engine as one group. The transfer writes one record at a time, so an interruption can split the group.
    - No engine resumes or reconciles a task of a split group.
    - A split group always completes toward `legacy`, also when a later build restores the kind, because the kernel never takes a `legacy` task.
    - The running daemon finishes the transfer, or the legacy engine does so after it takes the daemon's lock. A repeated transfer skips the records that already moved.
- **Children.** A child task gets its parent's engine and `origin`, even if new tasks of its kind would now start in another engine (decision 13).
- Before a run continues, the engine checks that it still owns the task.
- **Ownership changes in two cases only:**
    - **Handover.** A live owner first closes the task to new input, and tells a client that sends one that the input was not accepted. It then drains the task: it ends each run as `interrupted`, brings the projections up to date, then calls `transferOwner`.
    - **Takeover after a revert.** When a task's kind is not in the running build's flip set (decision 13) and the daemon is dead, the legacy engine takes the daemon's lock to prove it is dead, then brings the legacy files up to date from the journal, then calls `transferOwner` from `kernel` to `legacy`. It skips tasks whose `origin` is `acp`.
- The kernel never takes a `legacy` task. When the user resumes a legacy task whose kind is in the flip set, the kernel starts a new task from the legacy history, and the original becomes read-only. The history shows one continued task.
    - If the legacy task is running in any window, the resume continues it in the legacy engine.
    - The kernel reads the legacy history read-only, so this also works after the legacy engine is deleted.
    - The original stays unchanged. After a revert, the legacy engine continues the new task from its legacy files (decision 13).
    - The new task keeps the session authority that the original recorded (decision 7).
    - A task never moves live between engines or hosts.

The review models `EngineOwner`, `DelegOwner`, and `Takeover` cover these rules. `Takeover` covers the kernel-to-legacy direction only, because the kernel never takes a legacy task. Phase 1 extends it to cover a split group. In `DelegOwner`, child inheritance means the fixed configuration never produces a parent and child with different engines, so the pair-write rule is stated but not exercised there.

### 6. One daemon per storage path

- The lock is keyed by the storage path, not by the release track. Stable and nightly use the same extension ID and the same `globalStorageUri`, so they share one daemon.
- **Different builds.** Only a window that runs the installed build can replace a daemon from another build, in either direction, so moving from a pre-release build back to a release works. That window asks the running daemon to drain and exit, then takes the lock. If the old daemon does not exit before a timeout, the window asks the user to stop it. The stop checks the process identity first: the PID and the process start time recorded when the process started (decision 8). A stopped daemon counts as a crash for recovery. A window still running a build that is no longer installed connects as a client if their AHP versions overlap. Otherwise it asks the user to reload.
- **Registration file.** `daemon.json` lives in a per-user directory.
    - On macOS and Linux, the directory has mode `0700` and the file has mode `0600`.
    - On Windows, the daemon creates the directory, then removes inherited permissions and grants access to the current user only, with the built-in `icacls` tool. Only then does it write the file in that directory, through a temporary file and a rename. Before reading, a client checks that no other account has access.
    - A client refuses a registration file that fails these checks.
- A client checks liveness with an authenticated health request with a timeout. It does not trust the PID.

### 7. Client identity and authority

- The daemon assigns each connection a client ID and binds it to that socket. A client cannot choose its ID.
- **Roles.** The daemon gives a connection the role of the token it presents. A client never declares its role.

    | Role     | Token                                                        | Who                                               | Can do                                                                                                                                                                                                                 |
    | -------- | ------------------------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `ide`    | IDE token in the registration file, loopback only            | VS Code and JetBrains windows on the same machine | Register workspaces, set trust, create sessions, start turns, approve any tool in its workspaces, widen the remote set                                                                                                 |
    | `acp`    | A separate ACP token in the registration file, loopback only | The ACP adapter                                   | Create sessions only in workspaces that an IDE client registered and trusted. Start turns and approve tools in its own sessions. It cannot set trust, and the daemon ignores MCP server commands in ACP `session/new`. |
    | `remote` | One paired token per device                                  | Phones, other machines, tunnels, chat adapters    | Start turns and send inputs in existing sessions. Approve only tools in the session's remote set.                                                                                                                      |

- The role separation is a rule in the daemon and its clients, not an operating-system boundary. Any local process that runs as the same user can read the registration file. This is the same trust boundary as today's extension host.
- **Session authority.**
    - The journal records the sender's role with every input. `QueuedMessage` gains a sender field.
    - A session's authority is the lowest role among the inputs it has received. The order is `remote` below `acp` and `ide`, which are equal.
    - Once a session's authority drops, it stays dropped for every later turn, because the earlier input stays in the model's context. Condensing the context does not raise it. Only an `ide` client can raise it again, with an explicit action that the journal records.
    - A child task created by `new_task` inherits the authority of the session that created it.
    - When a child completes, its result is an input to the parent. The parent session's authority drops to the lower of the two.
    - In a session with `remote` authority, every tool call checks the session's remote set before any auto-approval setting (`alwaysAllowExecute`, `alwaysAllowMcp`, `alwaysAllowSubtasks`, and the others). A call outside the set waits for an `ide` client to approve it.
    - The default remote set is the read-only tools (`read_file`, `list_files`, `search_files`, `read_command_output`) and answers to `ask_followup_question`. Reads in the remote set stay inside the registered workspace and honor `.rooignore`, whatever `alwaysAllowReadOnlyOutsideWorkspace` says. A read outside the workspace needs an `ide` approval. An `ide` client can widen the set for one session.
    - Alternatives considered for the default: read-only tools plus edits with a preview (rejected: a remote approver could confirm an edit to an executable path such as `.git/hooks` or a `package.json` script), and an empty set (rejected: a remote client could not follow a task's progress).
    - In a session with `acp` or `ide` authority, the auto-approval settings apply as they do today.
    - This rule covers inputs from clients. Text that the model reads from files or tools can still carry instructions, as it can today.
    - The `history_item.json` projection records the session authority. The legacy engine enforces it for a task that returns from the kernel.
    - For such a task with `remote` authority, the legacy engine ignores the auto-approval settings for every tool outside the default remote set. A read, list, or search outside the task's workspace also needs an approval, as in the daemon. A child task inherits these limits. The legacy engine has no action that raises the authority.
- **Tokens.**
    - Each remote device gets its own token from a pairing step that a user starts in an IDE client. The daemon stores only a hash, and the user can revoke it.
    - **Pairing.** The IDE client shows a one-time pairing PIN, both as text and as a QR code that also holds the daemon's address. The PIN has 8 characters from a 20-character alphabet, as RFC 8628 section 6.1 recommends for user codes. It is valid for 5 minutes and usable once, and pairing closes after 5 failed attempts. The device sends the PIN to the daemon over the user's tunnel and receives its device token.
    - Alternatives considered for pairing: copying the device token itself to the device (rejected: a long-lived secret passes through the clipboard or a chat app), and an OAuth device flow (rejected: it needs an authorization server, and Zoo has no backend).
    - Native clients send the token in the `Authorization` header of the WebSocket upgrade.
    - Browser clients cannot set WebSocket headers. A browser client first sends an HTTP request with its device token in the `Authorization` header and gets a single-use ticket. The ticket is valid for 30 s and is bound to that device. The daemon checks the device's revocation state again when the ticket is used.
    - The ticket request and the WebSocket upgrade must come from an `Origin` on that device's allowlist. By default, the allowlist holds only the daemon's own origin.
    - A browser client stores its device token in IndexedDB on the daemon's own origin, never in `localStorage` on a shared origin.
    - The daemon compares tokens in constant time and checks the `Origin` and `Host` headers.
    - Zoo never writes a token into a setting that Settings Sync uploads.
- Each approval binds to a hash of the tool payload and expires.

### 8. Session context comes from the daemon

- A session's working directories must be inside a workspace that an IDE client registered.
- Each workspace's environment comes from the `ide` client that registers the workspace, plus an optional workspace environment profile. `remote` and `acp` clients cannot send environment variables.
    - The `ide` client sends its extension host's `process.env` when it registers the workspace. This is the environment Zoo's commands use today (`ExecaTerminalProcess.ts`), so an editor started from a terminal keeps that terminal's environment (venv, nvm, direnv, nix-shell). The environment is keyed by workspace registration, so two workspaces never share one.
    - The daemon holds each workspace environment in memory only. After a daemon restart, a recovered run waits, like `awaiting-credentials`, until an `ide` client registers its workspace again. The journal records a fingerprint of the session environment, not its values. If the new registration has a different fingerprint, the recovered run ends as `interrupted`, and the user decides what to do.
    - When two `ide` clients register one workspace, each session uses the environment of the client that created it.
    - On a remote host (SSH, WSL, Codespaces), the remote extension host is the `ide` client, so the same rules apply there.
    - Alternatives considered: always resolving the login shell (rejected: an editor started from a terminal would lose that terminal's environment, and on Windows the first window's environment would serve every workspace), and reading the Windows registry directly (rejected: it misses variables set by the process that started VS Code).
- The daemon builds every child environment from scratch. `execa` runs with `extendEnv: false`, and `ELECTRON_RUN_AS_NODE` is removed.
- The MCP SDK's `StdioClientTransport` merges `getDefaultEnvironment()` from the daemon process under the server environment. The daemon therefore sets every key in `DEFAULT_INHERITED_ENV_VARS` explicitly, so none of them comes from the daemon's own environment.
- On Windows, environment keys are not case-sensitive. The daemon merges keys case-insensitively, so `PATH` and `Path` never both reach a child.
- A stdio MCP instance is keyed by its server configuration, its workspace, and a fingerprint of its environment. A server marked `shared` gets one instance per environment fingerprint and uses the login-shell environment without any workspace profile. The daemon resolves that environment the way VS Code does (`src/vs/platform/shell/node/shellEnv.ts`): VS Code's per-shell arguments, a command that prints the environment between random markers, and a 10 s timeout. On Windows, VS Code resolves no shell environment, and the daemon uses its own.
- The daemon records the PID and the process start time of each stdio MCP server it starts. On its next start, it stops a recorded server only if a process with that PID still has the same start time. It reads the start time from `/proc/<pid>/stat` on Linux, from `ps -o lstart=` with `LC_ALL=C` and `TZ=UTC` on macOS, and from PowerShell `Get-Process` on Windows.
    - Alternatives considered: matching the command line (rejected: two instances of one server share it), and matching the PID alone (rejected: the operating system reuses PIDs).
- Project MCP servers, commands, and edits run only for trusted workspaces.

### 9. Secrets

- The journal never stores secret values. It stores secret references.
- A recovered run that needs a secret waits in `awaiting-credentials` until an IDE client pushes the secret with AHP `authenticate`.
- The daemon keeps secrets in memory only.

### 10. Lifetime

- The daemon stays up while any run is active. A run that waits for user input does not count, because it is durable.
- The daemon does not exit on idle while a paired remote device exists. A stopped daemon cannot accept a remote connection. As a result, the daemon can hold secrets in memory for a long time without an IDE window.
    - Alternatives considered: a service unit or an on-demand launcher (rejected: a new daemon has no secrets and no workspace environment until an IDE client connects).
- An idle shutdown and an upgrade use the same drain:
    1. Stop starting steps.
    2. Wait for running steps to finish. After a timeout, stop each running step's process tree, then append `interrupted` for it.
    3. If a build with a different flip set replaces the daemon, hand over each task with `origin` `ide` whose kind is not in that build's flip set (decision 13, decision 5).
    4. Exit.

The review model `IdleExit` covers the idle trigger. `IdleDrain` adds the upgrade trigger, the timeout, and a stop of a hung daemon. Both check that a step runs again only after the journal records why: a crash or an `interrupted` entry. The stronger rule that an at-most-once step never runs again is checked by `StepClasses`.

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

A client tool fails as `cancelled` when its client disconnects past the grace period. The default grace period is 500 ms.

### 12. Editors

- **VS Code**: the Zoo webview is an AHP client. The window contributes VS Code-only tools as client tools.
- **JetBrains**: the plugin starts the daemon with the Node runtime it already downloads. It shows the Zoo webview in JCEF as an AHP client and contributes JetBrains tools in Kotlin through the AHP Kotlin SDK. This replaces the emulated extension host.
- **ACP**: an adapter on the daemon serves ACP clients with the `acp` role.

### 13. Migration

The kernel replaces the legacy engine in the same way as the [run-state kernel tickets](../task-lifecycle-run-state-kernel-tickets.md): shadow first, then small flip PRs, with no user setting and no runtime switch.

- **Shadow.** The kernel receives the legacy engine's events for a task (model output, tool results, approvals, and inputs) and computes its own journal and projections, with no side effects. A comparison reports any divergence. Like the run-state kernel's comparison, it runs only in pre-release builds (`process.env.PKG_RELEASE_CHANNEL === "prerelease"`) and in Development and Test extension modes. A change stays in pre-release builds for only a few days before a release, so each shadow window is short. A flip PR lands only after the comparison for its kind of task has run clean through at least one pre-release window. The gate never chooses which engine runs a task. The shadow checks the turn loop and the projections only. The projection comparison includes `ui_messages.json` and `api_conversation_history.json`, because rollback depends on them. Recovery, step classes, ownership, and environments are checked by the TLA+ models and the e2e tests.
- **Flip set.** Each task record has a `kind` (for example, a top-level task from VS Code), and a child gets its parent's kind. Each build has a compile-time set of flipped kinds. An empty set means no flipped kind runs in the kernel. ACP kinds are not in the set.
- **Flips.** Each flip PR adds one kind to the flip set, so new tasks of that kind start in the kernel. The daemon accepts a new top-level task in the kernel only if its kind is an ACP kind or is in the daemon's own flip set. Otherwise it tells the client to start the task in the legacy engine, so a window that has not reloaded after a revert cannot start a task of the removed kind in the kernel. A revert takes effect when the first window reloads and replaces the daemon (decision 6). Like any change, a flip ships in pre-release builds for a few days before a release. Children follow decision 5. Existing legacy tasks stay in the legacy engine until the user resumes one (decision 5).
- **Rollback.** Rollback is a revert of the flip PR, which removes the kind from the flip set. When the reverted build starts, the daemon hands over each kernel task of a removed kind with `origin` `ide`. A running daemon from the previous build drains first (decisions 6 and 10). If the daemon is dead, the legacy engine takes over those tasks after it takes the daemon's lock (decision 5). Tasks of kinds still in the flip set stay in the kernel.
- **Clients with no legacy engine.** ACP sessions have no legacy engine, so ACP kinds always run in the kernel and are never in the flip set. A flip revert does not change ACP tasks. Rollback of ACP is a revert of the PR that adds the ACP adapter.
- **Downgrade limit.** A release without the ownership guard does not check `engine`, and no later change can make it check. The guard therefore ships in stable releases before the first flip PR. After kernel tasks exist, a downgrade to a release without the guard is unsupported. This limit reduces the risk and does not remove it.
- **JetBrains.** The JetBrains plugin has its own storage path and its own daemon. After phase 10 it has no legacy engine, so its rollback is the previous plugin version.
- The legacy engine opens a kernel task from `history_item.json`, `ui_messages.json`, and `api_conversation_history.json` after a handover or a takeover. In `api_conversation_history.json`, each tool call without a result gets a `tool_result`, because model APIs reject an unanswered tool call. A call that did not start gets the "interrupted" text that legacy resume writes today.
- A call with an `intent` and no result can have run. Its `tool_result` says that the outcome is unknown. The legacy resume prompt lists each such call, and the task continues only after the user answers. After that, the legacy engine does not auto-approve at-most-once tools for that task.
- An accepted input that no turn has used goes into `ui_messages.json`, marked as not sent, so that the user can send it again. The legacy message queue is in memory only. This applies to a handover and a takeover.
- The code that rollback needs ships before the first flip PR, and a flip revert does not remove it. This code reads the journal, writes the legacy files, and enforces session authority in the legacy engine.

### 14. No native modules

The kernel and the daemon load no native modules and no build tooling at runtime. Operating-system tools such as `icacls` are allowed.

## Consequences

- One process owns each task. The cross-host lifecycle cases go away. The ADR-0003 generation check stays inside a host, to reject stale completions and settlements from an older attempt.
- Ownership, step classes, approvals, and shutdown follow rules that the review models check.
- Ownership changes only by handover from a live owner, or by takeover from a dead daemon when a revert removes a task's kind from the flip set.
- No runtime switch exists. Rolling back the kernel needs a release with the flip reverted.
- The JetBrains plugin stops emulating VS Code.
- `engines.vscode` rises to at least `^1.101.0`, because `node:sqlite` needs Node 22.13 or later.
- Part B: Zoo runs in VS Code for the Web with fewer tools. A task there stops with its last tab and is not reachable remotely.
- New work: the kernel journal, the daemon host, roles and pairing, session authority, the shadow comparison, the environment resolver, the ownership guard, the legacy projections and authority check, and the editor clients.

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
