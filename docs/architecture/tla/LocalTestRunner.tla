-------------------------- MODULE LocalTestRunner --------------------------
(* Sources: scripts/test-local.mjs runTurbo, turboOption, concurrency selection, and turbo.json. Sinks: actual Turbo parsing and the installed Vitest worker.
Failures: tests start before bundling, worker limits are lost, duplicate default flags reject the test step, or logs misreport it. *)
(* Current review: 16 summary findings and inline CodeQL thread PRRT_kwDOSK-bwM68n0NV on PR #2757.
Cumulative ratchet totals: added 6, covered 3, gap 31 across 40 findings. The prior round added 1, covered 1, and recorded 15 gaps. *)
(* Finding 1 adds option-count and concurrency-log invariants. Finding 16 is covered by the existing no-CI reader input.
Other findings concern process launch APIs, parser oracles, test construction, CI wiring, model structure, prose, or PR scope. *)
(* Expectation: injecting a default when a caller already supplied the option makes actual Turbo reject the test step.
A caller option after -- belongs to the package. Default injection and logging inspect only the preceding Turbo arguments. *)
(* Remove WindowsUsesExecutable: it repeated a constant without representing an executable choice. Process-launch tests cover it.
Remove unused Turbo cache state from LintCache: extension lint invokes ESLint directly. These are model corrections, not runtime fixes. *)
(* The integration tests must start the real runner before real Turbo and Vitest. Fixture code is static and inputs are JSON data.
Inline alert: https://github.com/Zoo-Code-Org/Zoo-Code/security/code-scanning/49. No source-code interpolation is needed. *)
(* Parsed limits, caller option classification, and process outcomes are oracles. Do not copy the CLI parser into this model.
The model does not prove dependency code, native Windows execution, elapsed time, or a memory budget. *)
(* Results: eight invariants hold over 36 states. All ten sabotage configs fail. No new runtime defect was found by TLC.
Replay: the old runner fails three real integration cases. All 16 runtime and configuration mutations fail their tests. *)
(* Validation: all 52 workflow, runner, and integration tests pass. The fixture starts real pnpm, Turbo, and Vitest.
Cost: one agent, no delegates; two focused model runs, one pre-fix integration replay, and 16 mutation replays. *)
(* Review ratchet, PR #2757 summary findings 1-11: covered 2 (#3, #5); gap 9.
#3 uses BundleBeforeTests; #5 uses TurboOptionsAreUnique. Worker and warning text in #9 is outside the model. *)
(* Gaps #1, #2, #4, #6, #7, #8, #9, #10, #11 concern scope, text, parser oracles, launch APIs, CI, or model sources.
The supplied summary has no thread links. Negative inputs and launcher names are checked on the real runner. *)
(* Expectation for this round: no new model failure. Failure outcomes and caller options are already input cases.
Failures to prevent: failed bundles start tests; package boundaries add options; logs show the wrong selected limit. *)
(* This round adds real-tool failure cases and focused input checks. No new invariant is needed for covered findings.
Results: 36 states pass all eight invariants; all ten sabotage configs fail. TLC found no new runtime defect. *)
(* Cost: one agent, no delegates; one successful model gate, 61 passing tests, and ten caught runtime mutations. *)
(* Follow-up expectation: no new model failure. CI launcher context, worker log text, and header totals are model gaps.
Failures: CI loses npm_execpath; the worker log ignores overrides; cumulative review totals omit a round. *)
(* Tests check the pnpm run source, both runner test sinks, and worker log values for every limit case.
These follow-up corrections refine the existing gaps. Native Windows execution remains a CI check. *)
(* Local Search review, scope finding 1: gap. PR boundaries are outside this runner model. No PR thread exists.
Both changes stay in this PR at the user's request. Existing runner functions and test sinks remain unchanged. *)
(* Review follow-up expectation: no new model failure. Preserve all eight invariants and all ten sabotage failures.
Failure to prevent: separating commands loses worker limits, bundle order, argument routing, or failure handling. *)
(* Review follow-up result: 36 states pass eight invariants; ten sabotage configs fail. 59 runner/workflow and 24 extension tests pass.
No new model defect was found. Separate branch contents were checked before the user chose to keep one PR. *)
(* Review follow-up cost: one agent, two model gates per subsystem, focused tests, and one branch ownership check. No delegates.
The initial sandbox run failed because TLC could not open a local socket. The permitted run passed. *)
EXTENDS Naturals
CONSTANTS WorkerValues, TaskValues, ReaderCases, RequireBundle, PassWorkers, PassConcurrency, RespectCI, ForwardThroughTurbo, ReportSpawnError, PreserveArgs, AvoidDuplicateFlags, ReportEffectiveConcurrency, RespectBoundary, FlagCases, Args
VARIABLES bundle, tests, workers, tasks, emittedWorkers, emittedTasks, emittedArgs, spawnError, reported
vars == <<bundle, tests, workers, tasks, emittedWorkers, emittedTasks, emittedArgs, spawnError, reported>>
Init == /\ bundle = "idle" /\ tests = "idle"
        /\ workers \in WorkerValues /\ tasks \in TaskValues
        /\ emittedWorkers = 0 /\ emittedTasks = 0 /\ emittedArgs = <<>>
        /\ spawnError \in BOOLEAN /\ reported = FALSE
Bundle(result) == /\ bundle = "idle" /\ (~spawnError \/ result = "failed") /\ bundle' = result
                  /\ reported' = (result = "failed" /\ spawnError /\ ReportSpawnError)
                  /\ UNCHANGED <<tests, workers, tasks, emittedWorkers, emittedTasks, emittedArgs, spawnError>>
StartTests == /\ tests = "idle" /\ (~RequireBundle \/ bundle = "ready")
              /\ tests' = "started"
              /\ emittedWorkers' = IF PassWorkers THEN workers ELSE 0
              /\ emittedTasks' = IF PassConcurrency THEN tasks ELSE 0
              /\ emittedArgs' = IF PreserveArgs THEN Args ELSE <<>>
              /\ UNCHANGED <<bundle, workers, tasks, spawnError, reported>>
Next == Bundle("ready") \/ Bundle("failed") \/ StartTests
Spec == Init /\ [][Next]_vars
BundleBeforeTests == tests = "started" => bundle = "ready"
VitestWorkers == IF ForwardThroughTurbo THEN emittedWorkers ELSE 0
WorkerLimitReachesTests == tests = "started" => VitestWorkers = workers
ConcurrencyReachesTests == tests = "started" => emittedTasks = tasks
ReaderBound(c) == IF c.envBound > 0 THEN c.envBound ELSE IF RespectCI /\ c.fixedCI THEN c.ciBound ELSE 0
ReaderLimitsArePreserved == tests = "started" => \A c \in ReaderCases : ReaderBound(c) = c.expected
SpawnErrorsAreVisible == bundle = "failed" /\ spawnError => reported
CallerArgumentsSurvive == tests = "started" => emittedArgs = Args
OptionCount(c) == IF c.supplied THEN
    IF c.beforeBoundary THEN IF AvoidDuplicateFlags THEN 1 ELSE 2
    ELSE IF RespectBoundary THEN 1 ELSE 0
    ELSE 1
TurboOptionsAreUnique == tests = "started" => \A c \in FlagCases : OptionCount(c) = 1
SelectedLimit(c) == IF c.beforeBoundary /\ c.supplied THEN c.requested ELSE c.fallback
LoggedLimit(c) == IF ~ReportEffectiveConcurrency THEN c.fallback
    ELSE IF ~RespectBoundary /\ ~c.beforeBoundary /\ c.supplied THEN c.requested
    ELSE SelectedLimit(c)
ConcurrencyLogMatchesCommand == tests = "started" => \A c \in FlagCases : LoggedLimit(c) = SelectedLimit(c)
=============================================================================
