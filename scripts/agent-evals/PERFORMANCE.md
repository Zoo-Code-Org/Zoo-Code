# Performance evaluations

Results are advisory. Read correctness and failure counts with each performance
comparison. Performance results never block publication.

## Task measurements

`coding-evals:compare` and `agent-evals.yml` now record `metrics.performance`.
JSON keeps individual attempts. Markdown adds paired deltas, sample counts,
standard errors, requests per correct task, and a token-weighted cache hit ratio.

- Task time uses a monotonic clock. It starts at task command dispatch and ends
  at the first final completion message or accepted completion event. A stop or
  timeout ends at the observed stop boundary. Setup, acknowledgement, usage drain,
  teardown, and grading have separate fields. The old total duration remains.
- A correct task passes the hidden grader. A completion message alone does not
  establish correctness. Failed attempts contribute to requests per correct task.
- Adapters can report `inputAccounting`. Inclusive input includes cache reads
  and writes. Exclusive input excludes both. Uncached input includes cache writes.
  The standard OpenAI nested counters and Anthropic counters supply a contract
  when all fields exist. Custom top-level proxy counters preserve an unknown
  contract. Their input totals and cache ratios stay unavailable. Missing counters and unknown provider contracts stay unavailable.
- Cache hit ratio is summed cache-read tokens divided by summed total input.
  It is not an average of request ratios. A zero denominator is unavailable.
  Reported zero stays distinct from an absent field.
- Condensation success and failure counts use final messages, deduplicated by
  identity. Start events count unique attempts and identify automatic or manual triggers.
  Attempts remain unavailable when the evaluated revision emits no start event.
  Condensation calls do not emit normal request rows. Runs with condensation
  therefore exclude request and input totals from performance aggregates.
- Correctness activation uses IPC readiness alone. A separate bounded collector wait
  is part of setup, after activation and before task dispatch. Missing instrumentation
  does not cause an activation failure.
- The replay checks the actual seed and measurement runtime versions before it records a sample.
- The evaluation host samples its own RSS every 50 ms. It measures user and
  system CPU between task start and the first terminal observation. Results
  include the process ID, scope, interval, and sample count. Shared process work
  is not attributed to individual extension functions.
- Missing host results and timeout resource measurements stay unavailable.
  A foreign task cannot supply the current task's host sample.

Historical reports remain readable. They do not acquire invented metrics.
Performance deltas require matching measurement identities and repetition plans.
The identity includes instrumentation, CPU model, cores, memory, architecture,
Node, and VS Code. Existing fixture, settings, model, and grader pins still apply.

## Deterministic host and webview replay

The suite reuses the real VS Code heap harness. It opens an empty webview, loads
a large conversation, condenses a fixed context-pressure dataset, switches tasks,
and streams a fixed completion. The condensation step checks that context shrinks.
Workloads use repeated or unique tool output.

Each session uses fresh storage. The host receives an allowlisted environment
without provider keys. External fetches are blocked. A local mock uses fixed
stream timing. Replay does not establish live model quality or provider cache use.

Host CPU and sampled RSS stay separate from renderer measurements. Browser metrics
include layout, style, script time, sampled heap, and a sampled heap maximum.
Update latency spans the host handshake through a rendered marker and two frames.
It includes polling overhead. It is not pure React rendering or exact display time.

Primary runs use no forced GC, heap snapshots, or Playwright traces. `test:heap`
remains a separate retained-heap diagnostic. Its output cannot enter this report.
Sampled maxima do not establish exact peaks between samples or renderer process RSS.

Optional builds use `VITE_EVAL_PROFILE=1` to select React's profiling bundle.
They record numeric render durations and commit counts. Normal builds do not.
Do not mix these build modes. Measure profiling overhead separately.

## Commands

The manual CI workflow reads `performance-approved-commits.json` from reviewed main.
Add approved SHAs through review before dispatch. Dispatch inputs cannot grant approval.
For local runs, use full approved commit SHAs and the existing trust policy format. Use a fresh
absolute output directory for each comparison.

```sh
export HEAP_BENCHMARK_DIR=/tmp/zoo-performance-comparison
export TRUST_FILE=/tmp/zoo-performance-trust.json
export PERF_BASE_REF=<approved-baseline-sha>
export PERF_CANDIDATE_REF=<approved-candidate-sha>

pnpm --filter @roo-code/types build
node scripts/build-eval-json.mjs
pnpm --dir apps/vscode-e2e exec tsc -p tsconfig.json
pnpm performance-evals:prepare
HEAP_REPEATS=5 xvfb-run -a pnpm performance-evals:run
pnpm performance-evals:summarize
```

Preparation installs frozen dependencies and builds both complete revisions in
private Git worktrees. It does not replace one webview file. It refuses output
reuse and leaves the caller's checkout unchanged. Keep both builds until the run
ends. Remove the output directory when the comparison is no longer needed.

The driver alternates side order between repetitions and measures one host at a
time. Five repetitions per workload and side are the initial default. Start with
a baseline-against-baseline pilot. Increase repetitions when uncertainty exceeds
the change you want to measure. Small samples cannot establish small improvements
or stable tail percentiles. There is no automatic regression threshold.

The summarizer requires a complete generation and every planned repetition. It
rejects duplicates, foreign generations, changed builds, different runner identities,
and mixed profiling modes. It keeps raw samples, paired absolute and percentage
differences, and descriptive standard errors. A zero baseline has no percentage delta.

Artifacts include `builds.json`, `performance-plan.json`, raw measurements,
`performance-run.complete`, `performance-summary.json`, and `performance-summary.md`.
A direct `HEAP_REPEATS=1` Playwright run is a smoke check. It has no complete
comparison plan and cannot enter a benchmark summary.

Provider cache experiments need separate first-request and repeated-prefix runs.
Record the model, endpoint, cache settings, and TTL. Do not claim a cold provider
cache unless the experiment can establish it. Replay does not flush provider caches.

## Model checks

```sh
TLA_JAR=/path/to/tla2tools.jar docs/architecture/tla/check.sh EvalPerformance EvalPerformanceCollection
pnpm test:agent-evals:unit
```

The models check missing data, failed work, compatibility, and terminal freezing.
Tests exercise the same properties on code. The models do not prove the
implementation or measurement tools correct.

## CI

Run `agent-evals-performance.yml` by manual dispatch on `main`. Supply two approved
full commit SHAs. The workflow has read-only permissions and no provider secret.
It builds both revisions, runs five alternating repetitions, and keeps artifacts
for 90 days. Publication stays independent. The workflow is available after merge.

For a sampler overhead pilot, use identical revision builds in a fresh output
directory. Set `PERF_MEASURE_OVERHEAD=1` for `performance-evals:run`. The baseline
keeps boundary counters but disables periodic sampling. The candidate enables it.
The report identifies this as instrumentation overhead. It does not claim to
measure every cost of test hooks, polling, browser metrics, or React profiling.

## Model simplification

The report model derives three outputs from its inputs and phase. It stores six
variables instead of nine. A temporary reference model checked output equality
for all 16 guard combinations. Each run checked 96 states. No new defect was found.

The driver model uses phases for preparation and cleanup. Shared actions keep
state changes in one place. Two reference checks confirmed that signal and close
transitions retain their prior meaning. The model keeps observer outcome separate
from collector readiness. It also keeps signals between work and cleanup. The
base now checks 480 states instead of 192 because it covers preparation, timeout,
and independent observer outcomes. This increase does not measure product speed.

The collector model keeps its terminal history value to check that samples stop
changing after completion. Removing that value would remove the freeze check.
The code also derives interruption status from the existing cleanup promise and
binds runtime methods directly. The adapter test checks that it forwards each
runtime capability.

These choices follow the advice to [remove redundant state without hiding event
orders](https://learntla.com/topics/optimization.html), [check model refactors with
action properties](https://learntla.com/topics/tips.html), and [retain history
variables when they support a refinement check](https://lamport.azurewebsites.net/tla/auxiliary/auxiliary.html).
The reference checks compare models. They do not prove the code correct.

The replay driver uses a pure helper for repetition validation, alternating order,
and sampling settings. Its property tests cover all supported counts. Separate
tests hold preparation and sample reads pending. Removing the await, collector
ready check, or pending-read guard makes the tests fail.
