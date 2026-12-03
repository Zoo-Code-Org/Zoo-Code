---------------------- MODULE CustomToolSourceRetry ----------------------
(* Sources: runEsbuild diagnostics and the next source version in CustomToolRegistry.import.
Sinks: sourceFailures and compiler calls through all three directory-load entry points. *)
(* Failures: An unchanged source syntax failure reruns the compiler. A source edit cannot trigger a new build.
Invariants: Each source version builds at most once. A completed request after an edit builds once. *)
(* PR #2485: Round 8 added source-error memoization. Round 9, PRRT_kwDOSK-bwM67Mmrq, added changed-source retry.
The compiler diagnostic is an oracle. Dependency and unknown errors stay outside memoization. *)
(* Historical replays caught repeated builds and blocked rebuilds through all three entry points.
The prior recovery header records the costs and test results. No new runtime defect was found. *)
(* Expectation: Both existing sabotage configs must still fail after this independent check replaces their product model.
A source edit clears the remembered failure. The request phase identifies the source version without version counters. *)
(* Findings: Five states pass. Both sabotage configs fail their named invariants. No new runtime defect was found.
The 94-case registry suite passes, including unchanged failures and source edits through all three entry points. *)
(* Cost: Included in the recovery simplification cost. No fairness or eventual-request claim is made.
Gap: Cache I/O and clearCache failure resets use runtime tests. This model checks only source-error requests. *)
(* Sources: https://lamport.azurewebsites.net/tla/newmodule.html and Specifying Systems, section 3.4.
This independent contract has its own TLC root. It shares no state with the disk recovery model. *)
EXTENDS Naturals
CONSTANTS RememberSourceFailure, RebuildAfterEdit
VARIABLES request, remembered, compilerCalls
retryVars == <<request, remembered, compilerCalls>>
RetryInit == /\ request = "untried" /\ remembered = FALSE /\ compilerCalls = 0
SourceBuildFails == /\ request = "untried" /\ request' = "failed"
                    /\ remembered' = RememberSourceFailure /\ compilerCalls' = 1
Request == /\ request \in {"failed", "edited"}
           /\ request' = IF request = "failed" THEN "requested" ELSE "retried"
           /\ compilerCalls' = IF remembered THEN compilerCalls ELSE compilerCalls + 1
           /\ UNCHANGED remembered
EditSource == /\ request = "requested" /\ request' = "edited" /\ compilerCalls' = 0
              /\ remembered' = IF RebuildAfterEdit THEN FALSE ELSE remembered
RetryNext == SourceBuildFails \/ Request \/ EditSource
RetrySpec == RetryInit /\ [][RetryNext]_retryVars
UnchangedSourceDoesNotRebuild == compilerCalls <= 1
ChangedSourceCanRetry == request = "retried" => compilerCalls = 1
=============================================================================
