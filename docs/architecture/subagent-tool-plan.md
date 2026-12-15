# Run subagents through tool calls

Status — Experimental. The feature is off by default.

## Current behavior

Use a mode with read access. Enable **Subagents** in Experimental settings and save.
The extension asks for approval before each start unless automatic subtask approval is active.
Workers can inspect files when automatic approval and read-only access are both enabled.
Otherwise, workers can analyze the supplied context only. The parent can continue during a run.
Use **Zoo Code: Show Subagents** or the chat button to open the monitor.
Closing the monitor keeps runs active. Ending the parent releases the workers.
Each worker saves its result with the start approval when it finishes or stops.
Task disposal waits for pending result writes. Extension shutdown blocks new runs immediately.
It waits up to two seconds for pending writes before it continues with other cleanup.
If the host exits before a write finishes, the last result can be missing.
Reopen the task and select **Finished** to see the saved results.
If you rewind past a start approval, a late write cannot restore the deleted entry.
For older tasks, the monitor can recover results from saved tool responses.
The monitor shows active runs across the window and finished runs for the selected task.

Select a run to view its response. Filter the list by active or finished runs.
In a narrow panel, collapse the list to give the response more space.
Scroll up to pause automatic scrolling. Select **Jump to latest** to resume it.

Each run has a ten-minute timeout and a limit of twelve model requests.
The final request asks for a summary without more tools.
With automatic approval, the worker can retry temporary failures twice within the same request limit.
The worker reports a failed file operation to the model so it can use another source.
The parent must wait for active runs or stop them before it can complete.
The host retains up to 64 runs across active parents. Wait for up to eight IDs per call.
The monitor uses complete snapshots at most every 100 ms during streaming.
The host sends a fresh snapshot when the panel connects. No incremental replay is necessary.
Provider support for cancellation and tool continuations varies. Test each provider before release.

## Architecture decision

Keep the parent task active. Give it native tools to start, inspect, wait for, and stop background runs.
Use one extension-host service for all sidebar and editor providers in the same VS Code window.
A dedicated monitor subscribes to that service. Closing the monitor only removes its subscription.

The current implementation has three constraints.

- [ClineProvider](../../src/core/webview/ClineProvider.ts) disposes the parent during delegation.
  The [lifecycle model](task-lifecycle-model.md) tracks one awaited child. A second active delegation fails.
- [TaskScheduler](../../src/core/task/TaskScheduler.ts) defaults to one permit.
  A parent that holds this permit while waiting for a scheduled child can block both tasks.
- [ReadFileTool](../../src/core/tools/ReadFileTool.ts) and [SearchFilesTool](../../src/core/tools/SearchFilesTool.ts)
  use task state and approval callbacks. Concurrent calls on the parent can mix messages and approvals.

Keep the existing scheduler, task stack, persisted delegation records, and `new_task` behavior unchanged.
Do not add a second chat provider for the monitor. Keep the experiment independent of `parallelToolExecution`.

## User workflow

1. Enable **Subagents** in Experimental settings. Select a maximum number of concurrent runs and save.
2. Ask the parent to compare two modules. It starts one run per module and continues its own work.
3. Open **Show Subagents** from the chat or Command Palette. Inspect live activity for each run.
4. Stop one run if necessary. The parent can wait for the other result and report the partial outcome.

The default is off with two concurrent runs. Accept integers from one through eight.
Apply the limit across providers in the window. Exclude the parent from the count.
The first release supports workspace research. File changes and commands need a separate approval and conflict policy.

## Tool contract

| Tool               | Input                                                  | Result                                                                                 |
| ------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `spawn_agent`      | A nonempty instruction and optional short title        | Return a run ID and initial state after registration. Do not await model output.       |
| `get_agent_status` | Optional run IDs                                       | Return the caller's states, recent activity, and bounded final results.                |
| `wait_agent`       | One or more IDs, `any` or `all`, and a bounded timeout | Return run states and a timeout flag. A timeout leaves the runs active.                |
| `stop_agent`       | One ID                                                 | Remove a queued run or request cancellation. Return the current state on repeat calls. |

Derive ownership from the provider, task ID, and task instance ID. Never accept an owner from the model.
Use the original tool call ID to prevent duplicate starts during repeated dispatch in the same instance.
Reject unknown or foreign IDs before waiting. Register waiters and check the current state without an intervening await.
Count success, failure, and cancellation as settled. Remove listeners and timers on every exit.
Return exactly one tool result per call. Never inject asynchronous results into a later model turn.
Tell the parent to collect required results before completion. Use a later tool turn for dependent calls.

## Implementation order

### 1. Prove the isolated runner

Use a fake streaming provider first. Then verify one real supported provider with two independent requests.
Create a separate API handler, message history, parser scope, and abort controller for each run.
Use the parent's effective model profile, workspace, applicable rules, and mode restrictions.
Pass the instruction and explicit context only. Keep credentials in the extension host.

Start with list, search, and text read operations. Reuse the underlying file and search functions.
Check both the parent mode and the worker allowlist for every call.
Apply workspace boundaries, resolved paths, ignore rules, disabled tools, and approval policy.
Deny operations that require interactive approval in this version. Return a clear reason to the parent.
Block nested agents, delegation, mode changes, writes, shell commands, and external tools.
Bound turns, runtime, output, and cost. Account for worker usage separately and enforce shared parent limits.
Treat the worker's final answer as data. Do not use the parent's interactive completion flow.

Verify that a stopped stream cannot publish more output or start a new tool.
If a provider cannot support isolated tool calls, return an explicit unsupported-provider error.
Do not expose the feature until this test passes.

### 2. Implement the run manager

Add a pure transition function and an effect handler under `src/core/subagents/`.
Keep live run records in memory. Queue excess work in arrival order. Bound the queue and retained results.

- Move queued runs to running only after reserving capacity. Cancel queued runs without starting them.
- Move running runs to succeeded, failed, or stopping. Pass the abort signal to the API and local operations.
- Keep the slot until cleanup settles. Finish a stopped run as cancelled. Ignore late events.
- Settle each run once. Release capacity once in a cleanup path and start the next eligible run.
- Apply a higher limit immediately. After a reduction, let active runs finish before admitting work above the new limit.
- On disable, reject new starts, cancel pending and active runs, and settle waiters.
- On parent cancellation, disposal, delegation, or accepted completion, clean up that owner's runs.
  Verify disposal paths separately from public completion events. Stop all runs on extension shutdown.
- After a restart, report old IDs as unavailable. Never replay a start from history automatically.

### 3. Connect settings and native tools

Register `subagents` in `packages/types/src/experiment.ts` and `src/shared/experiments.ts`.
Define `subagentMaxConcurrency`, its bounds, and its shared default in the settings schema.
Include it in `ExtensionState`. Use local `cachedState` in SettingsView and ExperimentalSettings.
Save both fields through `handleSubmit`, `updateSettings`, and ContextProxy.
Apply validated values to the manager on startup and after settings changes, including imports.
Return both fields through `getState()` and both halves of `getStateToPostToWebview()`.
Add Korean and English labels and validation messages.

Update shared tool types, native definitions, NativeToolCallParser, mode filters, validation, and presentAssistantMessage.
Check both tool list paths in [build-tools.ts](../../src/core/task/build-tools.ts), including allowed function names.
Hide the tools when disabled and reject stale calls at dispatch. Check mode permissions again at execution.
Explain the difference from serial delegation in the enabled prompt. Keep the disabled prompt unchanged.

### 4. Add the live monitor

Register a command and a chat entry point. Open a dedicated VS Code WebviewPanel beside the editor.
Reuse an existing monitor on subsequent opens. Show the parent, title, state, elapsed time, current operation,
streamed answer, usage, errors, and final result. Provide a stop button for each queued or running agent.

Send a snapshot on ready or reconnect. Batch updates and keep bounded results in the host.
Show public output only. Exclude hidden reasoning, secrets, and raw file payloads.
Render text safely. Validate stop messages against the panel's visible runs in the host.
Use the same cancellation path for the panel and the tool. Reflect stopping until cleanup finishes.

## Release checks

- Test the manager with controlled promises. Cover a limit of two with three runs, two providers,
  changes to the limit, exceptions, queued cancellation, simultaneous stop and completion, and stale events.
- Test immediate and delayed waits, mixed outcomes, timeouts, parent abort, duplicate starts, and owner isolation.
- Test allowed and denied operations through tool discovery and dispatch. Test both provider tool list paths.
- Test unsaved edits, Save, reload, import and export, off and unset states, and invalid limits.
- Test snapshot recovery, closing and reopening the panel, and stopping a run while the parent waits.
- Use a VS Code smoke test for two delayed streams, a queued third run, and a stop from the real panel.
  Confirm the parent stays active and the existing delegation flow still works with the experiment off.
- Run package-local Vitest suites, type checks, and ESLint with suppression pruning.
  Model the new queue and cancellation races. Run `pnpm lifecycle:model-check` and `pnpm test` for lifecycle changes.
  The existing optional fan-out model does not verify this independent queue.
