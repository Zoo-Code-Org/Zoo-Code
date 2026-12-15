---------------------- MODULE CustomToolCacheRecovery ----------------------
(* Sources: CustomToolRegistry.import, copyEnvFiles, loadFromDirectoryIfStale, clearCache, and runEsbuild diagnostics.
Sinks: bundle.mjs, copied env files, lastLoaded, sourceFailures, the next cleanup entry, and compiler calls. *)
(* Failures: An incomplete or unsafe bundle is reused. A failed load or deleted entry cannot rebuild.
Cleanup stops after an entry error. clearCache leaves a stale freshness mark. *)
(* Source failures: An unchanged source syntax failure reruns the compiler. A source edit cannot trigger a new build.
The source-retry actions share no variable with disk recovery. They interleave in one spec. *)
(* Invariants check disk contents, completed requests, and compiler calls. Compiler and filesystem results are oracles.
One initial build, one deletion, and one subsequent request bound each trace. No fairness claim is made. *)
(* Review ratchet, PR #2485: Round 7 added 6. Round 8 added 1 (unchanged-source memoization) and covered 1.
Round 9 added 1 (PRRT_kwDOSK-bwM67Mmrq, completed request after an edit) and covered 1 (PRRT_kwDOSK-bwM67Mmru). *)
(* Round 10, supplied review at 0c14b2cf13: added 3 (1, 3, 4) here. CustomToolCache holds the totals for all specs.
Round 11 folded CustomToolSourceRetry into this module. The two retry sabotage configs moved with it. *)
(* Findings: Replays caught partial deletion, loose-directory retry, removal of lastLoaded.clear, repeated builds,
and blocked rebuilds after an edit. No new runtime defect was found in round 11. *)
(* TLC, round 11: CustomToolCacheRecovery.cfg passes all ten invariants (75 states). All eleven sabotage configs fail.
KeepFailureAfterEdit fails ChangedSourceCanRetry. RepeatedSourceBuild fails UnchangedSourceDoesNotRebuild. *)
(* Cost: About 5 to 15 minutes per round, one agent, no delegates. Round 11 fold took about 10 minutes.
Gap: Concurrent builders, pending temporary files, and power-loss durability remain outside this model. *)
(* Basis: https://lamport.azurewebsites.net/tla/book-02-02-27.pdf, sections 3.1 and 3.4. *)
EXTENDS Naturals
CONSTANTS ClearFreshness, BundleFirst, RepairLoose, CommitSuccessOnly, EnvBeforeBundle,
          UseMemoryMirror, RecheckDirectory, ContinueCleanup, CurrentFormatOnly,
          RememberSourceFailure, RebuildAfterEdit
VARIABLES stage, bundle, env, safeDirectory, marked
recoveryVars == <<stage, bundle, env, safeDirectory, marked>>
RecoveryInit == /\ stage = "idle" /\ bundle = "absent" /\ env = FALSE
                /\ safeDirectory = TRUE /\ marked = FALSE
Begin == /\ stage = "idle" /\ stage' = "building"
         /\ marked' = ~CommitSuccessOnly
         /\ UNCHANGED <<bundle, env, safeDirectory>>
CopyEnv == /\ stage = "building" /\ env' = TRUE
           /\ UNCHANGED <<stage, bundle, safeDirectory, marked>>
(* The compiler can recreate a deleted entry with loose permissions. *)
ClearDuringBuild == /\ stage = "building" /\ safeDirectory' = FALSE
                    /\ UNCHANGED <<stage, bundle, env, marked>>
Commit == /\ stage = "building" /\ (~EnvBeforeBundle \/ env)
          /\ (~RecheckDirectory \/ safeDirectory)
          /\ stage' = "loaded" /\ bundle' = "ready" /\ marked' = TRUE
          /\ UNCHANGED <<env, safeDirectory>>
(* A safe directory is private, or absent and available for private creation on the next request. *)
LoadFails == /\ stage = "building" /\ stage' = "failed"
             /\ marked' = IF CommitSuccessOnly THEN FALSE ELSE marked
             /\ safeDirectory' = IF RepairLoose THEN TRUE ELSE safeDirectory
             /\ UNCHANGED <<bundle, env>>
Retry == /\ stage = "failed" /\ stage' = "retried"
         /\ bundle' = IF safeDirectory THEN "ready" ELSE "absent"
         /\ env' = safeDirectory /\ marked' = safeDirectory
         /\ UNCHANGED safeDirectory
DeleteEntry == /\ stage = "loaded" /\ stage' = "deleted"
               /\ bundle' = "absent" /\ env' = FALSE
               /\ UNCHANGED <<safeDirectory, marked>>
Reload == /\ stage = "deleted" /\ stage' = "reloaded"
          /\ bundle' = IF UseMemoryMirror THEN bundle ELSE "ready"
          /\ env' = IF UseMemoryMirror THEN env ELSE TRUE
          /\ UNCHANGED <<safeDirectory, marked>>
(* The bundle is the commit marker. Invalidate it before recursive deletion can remove env files. *)
ClearCache == /\ stage = "loaded" /\ stage' = "clearing"
              /\ marked' = IF ClearFreshness THEN FALSE ELSE marked
              /\ bundle' = IF BundleFirst THEN "absent" ELSE bundle
              /\ UNCHANGED <<env, safeDirectory>>
PartialDelete == /\ stage = "clearing" /\ stage' = "cleared" /\ env' = FALSE
                 /\ UNCHANGED <<bundle, safeDirectory, marked>>
StaleReload == /\ stage = "cleared" /\ stage' = "staleReloaded"
               /\ bundle' = IF marked THEN bundle ELSE "ready"
               /\ env' = IF marked THEN env ELSE TRUE
               /\ UNCHANGED <<safeDirectory, marked>>
CleanupFails == /\ stage = "clearing"
                /\ stage' = IF ContinueCleanup THEN "nextEntry" ELSE "stopped"
                /\ UNCHANGED <<bundle, env, safeDirectory, marked>>
(* The old format can contain a bundle without copied env files. *)
OldDiskHit == /\ stage = "idle" /\ ~CurrentFormatOnly
              /\ stage' = "loaded" /\ bundle' = "ready" /\ marked' = TRUE
              /\ UNCHANGED <<env, safeDirectory>>
RecoveryNext == Begin \/ CopyEnv \/ ClearDuringBuild \/ Commit \/ LoadFails \/ Retry
                \/ DeleteEntry \/ Reload \/ ClearCache \/ PartialDelete \/ StaleReload \/ CleanupFails \/ OldDiskHit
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
RecoverySpec == /\ RecoveryInit /\ RetryInit
                /\ [][(RecoveryNext /\ UNCHANGED retryVars) \/ (RetryNext /\ UNCHANGED recoveryVars)]_<<recoveryVars, retryVars>>
FailedLoadIsRetryable == stage = "failed" => ~marked
PublishedEntryIsComplete == bundle = "ready" => env
PublishedDirectoryIsSafe == bundle = "ready" => safeDirectory
DeletedEntryCanRebuild == stage = "reloaded" => bundle = "ready"
CleanupDoesNotStop == stage # "stopped"
PartialCleanupInvalidatesEntry == stage = "cleared" => bundle = "absent"
LooseEntryCanRetry == stage = "retried" => bundle = "ready"
ClearedEntryReloads == stage = "staleReloaded" => bundle = "ready"
UnchangedSourceDoesNotRebuild == compilerCalls <= 1
ChangedSourceCanRetry == request = "retried" => compilerCalls = 1
=============================================================================
