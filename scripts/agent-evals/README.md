# Agent evals fixture substrate

See [Performance evaluations](./PERFORMANCE.md) for task metrics, host and webview replay, and comparison commands.

This directory holds the reusable, trusted fixture execution substrate. One
controller runs a registered fixture inside one isolated VS Code extension
host and writes a versioned, metadata-only structured trace. It carries no
knowledge of any provider, task solution, or grading rule.

## Layout

| File                               | Purpose                                                                                                                                            |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`contract.ts`](./contract.ts)     | Fixture contract and validation: identity, version, workspace files, prompt, tool policy, execution limits, settings projection, settings builder. |
| [`registry.ts`](./registry.ts)     | Trusted in-memory registry. Fixtures enter only through validated registration from repo code. No file, URL, or dynamic loading exists.            |
| [`runner.ts`](./runner.ts)         | Execution controller: startup correlation, bounded event buffering, request accounting, bounded teardown.                                          |
| [`trace.ts`](./trace.ts)           | Trace schema version 1, request accountant, stable digests, fixed notes.                                                                           |
| [`launcher.ts`](./launcher.ts)     | The single VS Code launcher: download, isolated spawn, IPC client, atomic artifact writes, run identity.                                           |
| [`isolation.ts`](./isolation.ts)   | Child environment allowlist and launch arguments.                                                                                                  |
| [`task-start.ts`](./task-start.ts) | Correlated StartNewTask waiter.                                                                                                                    |

## Fixture contract

A fixture is trusted in-repo data. The contract has no executable hooks, no
URLs, and no paths outside the declared workspace files. The only function is
`buildConfiguration(credential)`, which maps one credential to extension
settings. Validation rejects path traversal, drive letters, oversized files,
missing limits, and non-boolean tool allowances. The launcher repeats the
workspace containment check at write time.

Execution limits are enforced, not decorative. The controller applies the
activation, task start, task run, usage drain, and teardown step limits, and
the trace records the measured durations.

Two launch options are off by default. `testsPath` adds `--extensionTestsPath`
to the VS Code launch; that module's `run()` must never settle, because VS Code
exits once it does. `holdBeforeTeardownMs` holds the finished task on screen
for that window after the completion message, before teardown starts.

## Structured trace

Each run writes `trace.json` with `traceSchemaVersion: 1`. The trace is
metadata only. Prompts, model output, reasoning, tool arguments, error
payloads, and storage paths are excluded. Provider settings appear only as
the explicit nonsecret projection in `settings`.

Accounting rules:

- Request rows upsert by message timestamp across created and updated
  `api_req_started` messages.
- Usage snapshots come from extension events. The trace keeps the latest
  snapshot only and never sums cumulative snapshots.
- Zero token or cost values can be defaults from the adapter or the task
  layer. The trace labels event-sourced numbers and never claims a provider
  measured a zero.
- `contextTokens` is an extension context estimate.
- `apiReqRetriedMarkers` counts retry marker messages. It is not an HTTP
  retry count.
- Missing values carry a reason, such as `notReported` or
  `noUsageEventsObserved`. They are never filled with zero.
- The settings digest is SHA-256 over an explicit nonsecret projection. The
  run fails closed before launch if the projection contains the credential.
- Execution result, accounting completeness, and teardown status are three
  separate sections. A teardown failure never changes an execution code.

Events that arrive before the task start acknowledgment are buffered with a
fixed cap. After acceptance the controller replays only events that belong to
the accepted task and counts the rest as foreign or malformed. After an
extension-reported completion the controller drains late usage events for the
bounded drain window.

## Terminal code semantics

The trace carries two different completion signals. Reviewers must not merge
them:

- `COMPLETED` requires the extension `taskCompleted` event. The extension emits
  it only after the completion result is accepted, or a delegated subtask hands
  back, and the turn is persisted. A stop request, teardown, or a later session
  loss never changes this code.
- `execution.completionMessageSeen` records the final `completion_result`
  message for the accepted task. That message is model output, not acceptance.
  It never produces `COMPLETED`.
- `STOPPED` with `adapterStopAfterCompletionMessage` names an observer stop
  after that message. `STOPPED` with `adapterStop` names an observer stop
  without it. `TASK_RUN_TIMEOUT` is the bounded run window expiry. A seen
  message still appears in `completionMessageSeen`.
- `SESSION_LOST` covers disconnects and interrupts. A manual stop after
  completion output stays `SESSION_LOST`.
- The usage drain runs after a `taskCompleted` event and after an observer stop
  that followed the final `completion_result` message. It stays inside the
  bounded drain window. A plain stop, a run timeout, and a session loss get no
  drain.

## Checks

```sh
pnpm test:agent-evals:unit
pnpm agent-evals:check-types
```

Both run offline. No check spawns VS Code or touches a provider.

## Coding evaluation framework

The coding framework layers an evaluation on the substrate. It grades runs,
repeats them, and compares two exact commits. It stays independent from any
release process: a maintainer runs it locally or on demand.

| File                          | Purpose                                                                                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coding-fixtures.ts`          | Five frozen coding fixtures. Each ships a known-good workspace, one prompt, a tool policy, limits, hidden acceptance tests, and two reference solutions. |
| `coding-suite.ts`             | Suite identity `coding-basic-v1`, registration, and the suite content digest.                                                                            |
| `coding-workspace.ts`         | The immutable initial-state digest, fresh workspace builds, and fresh grading copies.                                                                    |
| `coding-grader.ts`            | The grader contract, version, driver invocation, and the local subprocess runtime.                                                                       |
| `grader-driver.mjs`           | The acceptance-test driver. Runs the workspace tests and writes one result JSON file.                                                                    |
| `container-runtime.ts`        | The default grading runtime. Builds and runs the locked-down container invocation.                                                                       |
| `coding-outcomes.ts`          | Outcome rules: `correct`, `incorrect`, `timed out`, `grading failure`, `infrastructure failure`.                                                         |
| `coding-pricing.ts`           | The operator-maintained price table and the run cost estimate.                                                                                           |
| `coding-metrics.ts`           | Per-run metrics: requests, usage, tool calls, cost, unavailable telemetry, cost per successful task.                                                     |
| `coding-run.ts`               | One repetition: substrate run, final-workspace capture, grading, outcome, metrics.                                                                       |
| `coding-pins.ts`              | Pinned comparison inputs and the incompatibility check.                                                                                                  |
| `coding-stats.ts`             | Three repetitions, success rates with Wilson intervals, paired differences.                                                                              |
| `coding-report.ts`            | The self-contained JSON report and the Markdown renderer.                                                                                                |
| `coding-compare.ts`           | The comparison orchestration and the side result shape.                                                                                                  |
| `coding-side.mts`             | One comparison side: rebuilds the evaluated tree, then all fixtures times N repetitions on it, graded, with pinned inputs.                               |
| `coding-summary.mts`          | Validates candidate results through the shared side-result validator and writes the Actions summary.                                                     |
| `release-baselines.ts`        | Validates, fetches, compares, and prepares immutable approved baseline records.                                                                          |
| `authorize-evaluation.mts`    | Checks protected refs, fresh exact-head release approval, and the baseline snapshot before provider execution.                                           |
| `evaluation-authorization.ts` | Pure ref and release-review guards used by the authorization command.                                                                                    |
| `baseline-proposal.ts`        | Binds the proposal digest and provenance and refuses stale baseline pointers.                                                                            |
| `baseline-handoff.ts`         | Builds the fixed Discord request and checks webhook delivery without logging credentials.                                                                |
| `apply-baseline-proposal.mts` | Lets Zoomote verify the approved run artifact and apply only the two baseline data files.                                                                |
| `notify-baseline.mts`         | Notifies Zoomote after a successful proposal upload.                                                                                                     |
| `promote-baseline.mts`        | Verifies workflow and release provenance, then prepares a data-only proposal artifact for Zoomote.                                                       |
| `host-build.ts`               | Verifies the extension entry and webview assets before launch. Writes fixed preparation diagnostics.                                                     |
| `coding-compare.mts`          | Two-commit comparison driver. Writes `comparison-report.json` and `comparison-report.md`.                                                                |
| `coding-trust.ts`             | The comparison trust policy: approved full commit SHAs, resolution, the approval gate, and the side environment allowlist.                               |
| `fs-atomic.ts`                | Atomic file publication through same-directory temp files and renames.                                                                                   |

The side and comparison publishers share a spec-driven publication protocol.
See [the output contract](../../docs/architecture/agent-evals-publication.md)
for its invariants, code boundaries, model checks, and review gate.

### Grading

- The grader is model-free and credential-free. It judges the final workspace state only.
- The final workspace is captured as bounded file data and rebuilt as a fresh copy. Hidden acceptance tests enter only that copy, so the agent can never read or change them, and one run can never inherit another run's files.
- The default runtime executes the driver in a uniquely named disposable container with no network, no capabilities, no privilege escalation, a read-only root filesystem, and fixed CPU, memory, and process limits. No environment variable passes through. Only trusted repo code runs with the provider credential. Fixtures and extension code from outside pull requests never do.
- Hidden acceptance tests execute solution functions in separate permission-restricted processes and validate returned values in the trusted test process. Solution imports cannot replace the acceptance assertions. The grader has its own wall-clock limit. On expiry the runtime attempts to remove the container by name, then deletes the output. Removal can fail and leave the container running. In that case, the runtime reports `graderContainerRemovalFailed`. A grader that hangs, crashes, or loses its runner is a `grading failure`. It is never an `incorrect` solution. The image pull happens before the timed run and never consumes grading time. The runtime resolves the immutable grader image digest from the local engine, and each graded run records its own identity. The container launches by that resolved identity rather than the mutable tag, and grading fails if no immutable identity is available. The side records that identity in the comparison pins and refuses to publish if run identities differ; it never fabricates a digest.
- The driver's result file is untrusted data: it is written inside the container where agent-written test code executes. The host reads it with a size bound and validates shape, bounds, and internal consistency. An invalid or inconsistent result is a `grading failure`, never a verdict.
- Each fixture ships two reference solutions. The known-correct solution must pass. The deliberately incorrect one passes the visible tests and must fail. Unit tests enforce both on every fixture.
- `createLocalSubprocessGradingRuntime` runs the same driver directly on the host. It does not give container isolation. It exists for unit tests and explicit local checks only and must never back a recorded comparison.
- The live `coding-evals:side` and `coding-evals:compare` entry points reject `--allow-unisolated-grading` instead of ignoring it. A recorded comparison always grades in the container runtime.
- The driver consumes structured Node test events. A trusted no-op after hook initializes per-file summaries for visible files. A naturally empty visible file contributes no test result; hidden tests still determine correctness. An explicit early exit lacks that completion summary and fails closed. stdout and stderr never supply verdict counts. Every literal test declaration in the frozen acceptance files must finish; a file-level pass or early successful exit is insufficient. Test children can read the grading workspace but cannot write files or launch processes.
- The driver publishes its result file atomically: the content lands in a unique same-directory temp file and is renamed into place. A failed write or rename removes the temp file, and the host treats a missing or invalid result as a grading failure.

### Comparisons

A paired comparison pins both commit SHAs, the suite digest, the settings digest, the model identifier, the grader version, the resolved grader image digest, and the runner environment on both sides. Different commit SHAs are expected. Any difference in the other pinned values marks the pair incompatible. The report records the values and flags the pair instead of dropping it. A side result with a malformed duration, cost, or outcome fails the comparison. Only an absent duration means that the run did not measure it.

The default is three repetitions per fixture per commit. Reports show success rates with Wilson 95% intervals and paired differences. They make no significance claim: three repetitions can show large regressions, not small improvements.

Paired outcome, duration, and cost deltas report the sample standard error of the mean candidate-minus-baseline difference. This estimate is unavailable with fewer than two measured pairs. With small samples it can be unstable, including zero for identical deltas. It is not a significance test.

Runs with incomplete token or cost accounting are flagged and excluded from aggregate cost comparisons. Missing token or cost values stay missing. Each request records provider-reported input tokens and a separately labeled context estimate. When the trace has no per-request context estimate, that value is unavailable; the last cumulative context estimate is never substituted. Operators must configure model rates to obtain cost estimates. The default price table has no rates. Estimates are unavailable without rates and carry no price-table identifier or date. Available estimates state that metadata and how cache reads and writes are priced. Cost per successful task divides the total attempt cost by the number of `correct` runs. It is unavailable when no run is correct, when a correct run lacks complete cost data, or when any attempt, including a failed one, lacks complete cost data. Duplicate-call detection and HTTP retry counts are reported as unavailable.

### Trust policy for comparisons

A comparison runs the extension code of two commits with the provider credential. A commit runs only when its full 40-hex SHA is listed in an explicit trust policy file. Ref names are resolved first and checked against the policy before any worktree is created or any process starts. A policy entry is a full SHA; short SHAs and ref names are rejected.

```json
{ "version": 1, "approvedCommits": ["<full-40-hex-commit-sha>"] }
```

The comparison driver, fixtures, grader, and report builder all run from the trusted checkout that invokes `coding-evals:compare`. Only the extension host loads an evaluated worktree. Worktree construction uses a private bare repository that borrows only Git objects. Source repository filters and hooks cannot run during checkout. The side process receives only the allowlisted environment plus the one named credential variable. The driver creates each side's fresh detached worktree of the approved commit. Each side then constructs its own fresh detached worktree of that same commit, installs the frozen lockfile dependencies and builds inside it, and launches every host against it, so each side runs only its own compiled extension of the approved commit. The install and the build consume the side's own wall clock (`--side-timeout-minutes`, default 120).

The side script runs the same gate on its own inputs. It requires `--trust-file`, resolves the full commit of its `--evaluated-root`, and rejects an unapproved or unreadable commit before it creates a host or reads the credential. It never executes a caller-prepared tree. After the gate it constructs a fresh detached worktree of the approved commit in private scratch space, verifies that the worktree resolves to the approved commit and holds no extra content, and then installs the dependencies from the frozen lockfile and builds inside that worktree with credential-free, allowlisted children. The side downloads VS Code once into fresh private scratch space and records a SHA-256 digest of the cache contents. Before each repetition it verifies the cache, copies it into private per-run scratch, and verifies the copy before launch. Evaluated hosts never receive the reusable cache path. Side and run cleanup remove their caches. It never executes a cached VS Code binary from the caller checkout. The host loads only build output this side produced from the approved commit, so dirty files, untracked files, ignored dependencies, stale build output, and symlinks in the caller's tree can never execute. The side removes its worktree on completion, on failure, and on interruption. Downloader children receive only the process allowlist plus `npm_config_proxy`, `npm_config_https_proxy`, and `NODE_EXTRA_CA_CERTS`. Proxy credentials stay out of evaluated build, host, and grader environments and reports. The `--credential-env` name must come from the supported provider variable allowlist; an arbitrary name can never forward an unrelated parent secret. Worktree install and build children receive an allowlisted environment and a temporary HOME with isolated XDG and npm configuration. Parent package-manager configuration and registry URLs are not forwarded. The prepared tree is checked against the raw bytes in the approved commit, and tracked symlinks are rejected.

Every driver child, the side included, runs detached in its own process group and is tracked by one guard. The driver's guard tracks the side; the side's guard tracks its own worktree, install, and build. A SIGINT or SIGTERM that reaches only the driver terminates the side group through a bounded SIGTERM-then-SIGKILL escalation. The side gives its preparation children a five-second grace and waits for termination before it removes its worktree or exits. It reports the active preparation group over IPC so the comparison can terminate that group if the side cannot finish shutdown. Side scratch directories live inside the comparison scratch tree during paired runs. Parent IPC disconnects enter the same SIGTERM shutdown path as signals, including host teardown, and stop further repetitions. The side also checks the connection at execution boundaries. The driver's worktree cleanup also waits for the driver's escalation before it removes any tree.

### Output publication contract

Artifacts are published atomically: content lands in a same-directory temp file and is renamed into place. A reader never sees a partial file.

A side run acquires an exclusive lock for its canonical output directory before invalidation and holds it through execution, publication, and final cleanup. An overlapping standalone side, including a symlink alias, fails before touching results. An interrupt during final cleanup removes the published result and artifacts before releasing the lock. Side locks live beside the canonical output directory, independent of temporary-directory environment variables. A heartbeat renews ownership every 10 seconds; abandoned locks expire after 30 seconds. Output paths cannot contain an `artifacts` component, including through symlink aliases, because that name is reserved for managed artifact trees. The comparison validates its temporary parent before creating scratch or worktrees. If that parent contains `artifacts`, set `TMPDIR` to a directory outside managed artifact trees.

A side run invalidates its output directory first. Before the first repetition executes, the side removes any previous `side-results.json` and then the whole `artifacts` tree, so stale results from an earlier rerun can never survive. The authoritative result goes first, so an error or an interruption during invalidation leaves the generation incomplete, and consumers fail closed until the new atomic publication. A repetition that throws has its partial artifact directory removed before the next repetition starts. If that cleanup fails, the side removes its completion marker and artifact tree and fails without publishing. `side-results.json` is the completion marker: it appears only after every repetition of the current invocation finished, and consumers must require it and treat its absence as a failed side. A side rerun that cannot remove a stale artifact fails before any repetition runs.

The side process arms one flag when it receives SIGINT or SIGTERM. The flag starts no further repetition and blocks the completion marker, so an interrupted side exits with the conventional signal code and publishes nothing.

Comparisons acquire an exclusive lock for the canonical output directory before invalidation and hold it through publication and all failure or interrupt cleanup. An overlapping comparison (including a symlink alias of `--out`) fails before touching reports. Locks live beside the canonical output directory, independent of `TMPDIR`; after a hard crash, remove a stale lock only after verifying no comparison owns that output.

The comparison reports are published as one generation. `comparison-report.json` and `comparison-report.md` carry the report's `generatedAt` stamp, and `comparison-report.complete` holds that stamp; it is written last. Consumers must require the marker and match its stamp against the report files. `readPublishedComparisonReport` enforces this: it returns the report only when the marker exists and its stamp matches both files. The marker is removed before publication starts, so a crash between the two file publications leaves a detectable incomplete generation instead of a mixed one. A thrown failure rolls both files back; a failed comparison leaves no report files. This includes a failed release of the output lock. The release is synchronous after the last interrupt check, so an observed interrupt also removes the reports. Cleanup waits up to 35 seconds for abandoned side locks to expire, preserves live writers, and retains the original failure alongside any cleanup errors.

### Commands

```sh
# Unit tests and type checks. Offline. No VS Code, no provider, no containers.
pnpm test:agent-evals:unit
pnpm agent-evals:check-types

# One comparison side against the real provider. Requires the trust policy,
# the credential environment variable, and the container runtime for grading.
pnpm coding-evals:side --reps 3 --out /tmp/side-out --trust-file trust-policy.json

# Full paired comparison of two approved commits.
pnpm coding-evals:compare --baseline <sha> --candidate <sha> --trust-file trust-policy.json --reps 3 --out /tmp/compare-out
```

### Manual GitHub Actions run

The `Coding task evaluations` workflow runs the candidate only.
It compares candidate results with approved product and measurement baselines stored in Git.
It never executes a baseline commit. Promotion uses a separate approved workflow.
The report is advisory. It does not block or publish releases.

Before the first run, check the `final-vscode-review-smoke` environment in repository settings.
Require reviewer approval. Under Selected branches and tags, permit Branch `main` and Tag `v*.*.*`.
Set its `FINAL_SMOKE_OPENAI_API_KEY` secret to the provider key used by the coding fixtures.
These settings are required. Workflow YAML cannot enforce environment reviewer settings.

The original candidate-only workflow passed all 15 attempts in run `46338736128`.
The protected-tag orchestration and baseline promotion still need their first approved live runs.
The temporary branch trigger and guard exception have been removed.

A new manual workflow must first exist on the default branch.
See [GitHub manual workflow requirements](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).

Pushing a protected `v*.*.*` tag starts this workflow independently of Marketplace publishing.
The workflows share no job dependency. Publishing does not wait for evaluation approval, completion, or success.
The evaluation job uses the `final-vscode-review-smoke` environment secret directly after approval.
The provider step rejects an empty key before launch. No reusable-workflow secret mapping is needed.
Evaluation failures retain their own failure status and cannot fail the publishing workflow.
A maintainer reviews and acknowledges the available report. If it is pending at publication, record that fact and review it later.
For an independent manual run, dispatch `Coding task evaluations` on protected `main` or a protected stable tag.
Review the exact commit SHA before you approve access to the environment.
The workflow runs five fixtures three times. Each run uses the real provider and can incur charges.
The side runner builds an isolated worktree and grades in Docker.
It runs `pnpm -w bundle` in that worktree. Turbo builds the webview as a bundle dependency.
The generic workspace `pnpm build` command does not create the extension entry.
Before launch, the runner requires a nonempty extension entry, webview script, and webview stylesheet.
It writes their readiness to `artifacts/preparation-diagnostics.txt`, then stops if an output is missing or invalid.
This report contains fixed readiness labels. It contains no host logs, settings, or credentials.

Read the candidate summary and download the artifact for detailed metrics and traces.
Artifacts expire after 90 days. They are not durable approved baselines.
An incomplete side fails the summary step. Its available traces remain available for diagnosis.
Incorrect solutions appear in the advisory report. They do not fail a complete workflow run.
Infrastructure and grading failures fail the workflow after the summary is written.
The report and available traces are still uploaded for diagnosis.
The TypeScript summary command uses `validateSideResultFile` and the shared repetition default.
The side CLI uses that default too. The workflow does not repeat the value in its command.
It also checks the current suite and agreement between run outcomes and metric outcomes.
Cost estimates remain unavailable until maintainers add real rates to the price table.

The live broken-candidate acceptance check from #2084 still requires a separate local comparison.
This workflow has no arbitrary commit input. It accepts protected `main` dispatches and protected stable tag runs.
It never permits a release branch or fork PR to reach the provider key.
Tag runs require a fresh approved same-repository `release/v[version]` PR to `main` at the exact tagged head.
A changed head, draft PR, wrong repository, moved tag, or stale approval fails before the provider step.

### Approved release baselines

Storage choice for #2085: keep compact approved results in this repository on protected `main`.
The directory is `scripts/agent-evals/baselines/`. This Git history outlives workflow artifact expiry.
Each `<sha256>.json` file contains an immutable manifest, individual metrics, and a Markdown report.
Its identity is the SHA-256 digest of its canonical JSON. Readers verify it before use.
The manifest includes the exact commit, extension version, suite and settings digests, model, grader,
runner environment, promotion requester and workflow identity, release URL, and price-table identifiers and dates.
An empty price-table list and `unpricedRuns` record unavailable pricing. They never imply zero cost.
The separate `index.json` selects product and measurement identities. Old records must never change or be removed.
Before evaluation, the workflow resolves current `main` and fetches the index and records from that exact commit.
Only JSON data enters the baseline reader. No code from that checkout executes.
This avoids stale baseline pointers in an older tag. The JSON release report records the baseline registry commit.
No baseline exists initially. Establish the first one after reviewing a complete evaluation and publishing its exact commit.

The product baseline represents the last approved stable release.
The measurement baseline records the approved model, settings, fixtures, grader, and runner configuration.
Changed pinned inputs, a changed repetition count, or different price tables on two priced sides produce an incompatible report.
They do not produce a normal comparison table.
Review and explicitly select a new measurement baseline when those inputs change.
Product-only promotion uses the same compatibility check during proposal preparation and application.
The summary shows correctness, input and output tokens, cache counts, tool calls, estimated cost,
and cost per correct task. Missing or partial accounting stays unavailable.
`release-report.json` includes the registry commit, the candidate, and the selected baseline records for offline review.
`release-evidence.json` contains the compact candidate result and its workflow identity.
Both files remain artifacts for 90 days. Only explicitly promoted evidence becomes durable.
Traces and videos are excluded from durable baseline records. The coding runner does not record videos.

Configure `agent-evals-baseline-promotion` before use:

- Restrict deployment branches to `main` and require maintainer reviewer approval.
- Reuse the release channel `DISCORD_RELEASE_WEBHOOK_URL` secret. Its bot mention triggers Zoomote.
- Keep Actions permissions read-only. Actions does not create or approve PRs.
- Keep normal branch protection, review requirements, and required checks on `main`.
- Do not permit force pushes or deletion of `main`. Review baseline files as release evidence.

The promotion job has no provider key or GitHub write permission.
Its GitHub token reads Actions evidence and repository data. The webhook secret enters only the notification step.
The command reads one successful manual or tag-triggered evaluation attempt from this repository.
It verifies the workflow path, artifact identity, exact commit, version, and published stable release tag.
It refuses infrastructure or grading failures and never runs downloaded code.
It uploads `proposal.json` for 90 days and records its byte-level SHA-256 digest.
After the upload succeeds, it posts the run, attempt, artifact name, record identity, and digest to the release webhook.
The fixed message asks Zoomote to follow
[the baseline PR command](../../contrib/roo/roo/commands/promote-evaluation-baseline.md).
It includes no provider output, traces, credentials, or arbitrary model instructions.

Zoomote waits for the exact promotion attempt to succeed and verifies it through GitHub.
The Discord message does not authorize a change. The successful protected-main run and its own artifact do.
The trusted `apply-baseline-proposal.mts` command takes the promotion run ID, attempt, and expected digest.
It verifies the run and downloads its named artifact once. It checks the exact bytes and their bound source metadata.
No manual artifact download or local proposal file is needed.
It checks current baseline pointers before writing exactly the new record and `index.json`.
Unrelated changes to `main` are permitted. Changed baseline pointers require a new approved proposal.
Zoomote uses its existing credentials to open the data-only PR. It must not approve or merge that PR.
Only a normal protected-main merge activates the new baseline.

After reviewing the report and publishing the same candidate commit:

1. Dispatch `Promote evaluation baseline` on `main` with the evaluation run ID, attempt, and stable release tag.
2. Select `product`, `measurement`, or `both`. The first promotion requires `both` or a measurement promotion first.
3. Review the inputs and approve the protected environment.
4. Wait for the proposal artifact and Zoomote's baseline PR. If notification fails, the artifact remains available.
5. Review the two data files and merge through normal checks. The new pointers become active only after that merge.

The workflow never writes directly to `main`, creates a GitHub branch or PR, or promotes on evaluation success.
Preparation records its exact dispatch commit. An unrelated advance of `main` does not invalidate that proposal.
The bot rejects changed baseline pointers when applying it. This is a precondition on the index being changed.
Do not change organization policy or enable Actions PR creation for this feature.

The promotion workflow cannot verify the configured environment reviewers. Maintainers must check those settings.
Git administrators can change history or branch rules. The integrity contract assumes protected, reviewed `main`.
Back up the repository through the normal repository backup process.
See [GitHub workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

The [release command](../../contrib/roo/roo/commands/release.md) defines the order:
approve release preparation and create the protected tag. Evaluation and publishing then run independently on that exact commit.
The release branch merges after publication, as before. Branch protection changes are not required for this lane.
The evaluation remains advisory and is not a required status check.
After publication, explicitly promote the reviewed stable release evidence.

The [workflow model](../../docs/architecture/tla/EvalWorkflow.tla) specifies provider execution and summary acceptance.
It treats GitHub environment approval and side output validation as external inputs.
It does not verify the environment settings on GitHub.
Run the model gate and the code properties after changes to these boundaries:

```sh
TLA_JAR=/path/to/tla2tools.jar docs/architecture/tla/check.sh EvalWorkflow EvalHostPreparation EvalBaselineReport EvalBaselines EvalReleaseOrder
node --test scripts/agent-evals-workflow.test.mjs
```

`EvalWorkflow` covers protected refs, environment approval, exact checkout identity, fresh tag review, and summary acceptance.
`EvalBaselineReport` covers record integrity, comparison compatibility, and historical report reads.
`EvalBaselines` covers authorized promotion, immutable records, upload ordering, and the verified bot handoff.
They share the record-validation predicate in `EvalBaselineRecord` without multiplying their unrelated input domains.
`EvalReleaseOrder` covers publication independence from evaluation and the final tag identity check.
GitHub API responses, configured reviewers, and human acknowledgement remain external oracles.
The models do not prove the implementation or repository settings correct.

The base model must pass. Each guard-removal variant must fail its invariant.
The code tests cover allowed inputs and rejected inputs at the same boundaries.

### Follow-up milestones

1. Configure the protected promotion environment and establish the first approved baseline. See issue #2085.
2. Later suites: repository navigation, debugging, and cost stress, toward the 21-task set.
3. Optimization experiments: per-request context instrumentation, non-progress loop detection, tool-output filtering, compaction strategies, and dynamic tool-schema loading.

Coding fixtures run in a host VS Code process without a filesystem sandbox. Command tools are disabled in both the mode and tool policy, and command auto-approval is off. Agents can read and edit workspace files; test execution happens only in the isolated grader. Fixture prompts do not request host commands.

### Settings for the protected-tag lane

Apply these settings before enabling the first tagged evaluation. Workflow YAML cannot configure them.

1. Open Settings → Rules → Rulesets. Keep `Protect Release Tags` active for `v*.*.*`.
   Keep Restrict creations enabled. Keep its existing approved release creators in the bypass list.
2. Add a tag ruleset named `Keep Release Tags Fixed`, targeting `v*.*.*`, with Active enforcement.
   Enable Restrict updates, Restrict deletions, and Block force pushes. Leave this ruleset's bypass list empty.
   Keep creation restrictions in the existing ruleset, so authorized release creators can still create new tags.
   Do not reuse or move a tag after evaluation. A new candidate needs a new tag and version.
3. Open Settings → Environments → `final-vscode-review-smoke`.
   Under Deployment branches and tags, select Selected branches and tags.
   Keep Branch `main`. Add a separate Tag rule `v*.*.*`. Do not add `release/*` or PR refs.
   Keep the `FINAL_SMOKE_OPENAI_API_KEY` environment secret and required maintainer reviewers.
   Before approval, verify the exact tag, release PR approval, and any workflow, fixture, or dependency changes.
   Enable Prevent self-review and disable administrator bypass if independent approval is required.
4. Open `marketplace-production`. Keep required reviewer approval enabled.
   Set Deployment branches and tags to Selected branches and tags. Permit Tag `v*.*.*` and Branch `main` for legacy manual publication.
   Review any available evaluation summary and record acknowledgement in the release PR. Publishing does not wait for that report.
5. Create `agent-evals-baseline-promotion`. Require maintainer reviewers and permit Branch `main` only.
   Add no provider credential to this environment. Apply the same independent-approval policy as above.
6. Keep Settings → Actions → General → Workflow permissions read-only.
   Leave Allow GitHub Actions to create and approve pull requests disabled.
   The workflow reuses `DISCORD_RELEASE_WEBHOOK_URL` to ask Zoomote to open the PR with its existing credentials.
   Keep that secret at repository level or add it to `agent-evals-baseline-promotion`.
   Apply normal main-branch reviews and checks to the bot's PR.

The tag rules authorize creation and prevent routine changes. The environment gates access to the provider key.
Neither control alone replaces review of the exact candidate commit.
Repository administrators can edit rules. The trust model assumes those administrative actions remain authorized.
See [tag rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
and [environment configuration](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).

### Simplification rationale

The consumer identifies the source by repository, run ID, and attempt. It downloads the named artifact once.
It still rejects a mismatched digest or source before it writes baseline files.
GitHub documents named artifact downloads and SHA-256 validation. Its download action warns on a digest mismatch.
This command treats a mismatch as an error.
See [artifact downloads](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)
and [artifact validation](https://docs.github.com/en/actions/tutorials/store-and-share-data#validating-artifacts).

The index precondition prevents a proposal from replacing baseline choices that changed after preparation.
Unrelated main commits do not change that precondition. This applies the resource-specific validation principle in
[RFC 9110 conditional requests](https://www.rfc-editor.org/rfc/rfc9110.html#name-conditional-requests).
The bot uses a private checkout. Protected PR review and merge checks still govern changes to `main`.

The models separate report-only inputs from promotion inputs. The release model groups terminal outcomes as `finished`.
Those distinctions do not affect the retained invariants. Positive-path tests and guard-removal variants remain required.
See Lamport's [discussion of abstract programs and model accuracy](https://lamport.azurewebsites.net/tla/science.pdf).
The smaller models do not prove the implementation correct.
