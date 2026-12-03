---------------------- MODULE CustomToolCacheRecovery ----------------------
(* Sources: CustomToolRegistry.import, copyEnvFiles, loadFromDirectoryIfStale, and clearCache.
Sinks: bundle.mjs, copied env files, lastLoaded, and the next cleanup entry. *)
(* Failures: An incomplete or unsafe bundle is reused. A failed load or deleted entry cannot rebuild.
Cleanup stops after an entry error. clearCache leaves a stale freshness mark. *)
(* Invariants below check disk contents and completed requests. Compiler and filesystem results are oracles.
One initial build, one deletion, and one subsequent request bound each trace. No fairness claim is made. *)
(* PR #2485 history: Round 7 added six recovery checks. Round 8 added unchanged-source memoization.
CustomToolSourceRetry now owns memoization and the round 9 changed-source check. *)
(* Round 9: PRRT_kwDOSK-bwM67Mmrq added the completed-request check. PRRT_kwDOSK-bwM67Mmru was covered.
Replay caught blocked rebuilds and path aliases. Round 9 cost was about five minutes, with one agent. *)
(* Supplied review at 0c14b2cf13: Added 3 (1, 3, 4), covered 5 (5, 6, 7, 8, 9), gap 2 (2, 10).
CustomToolLoadReport covers UI delivery (2). PR structure (10) has no runtime transition. *)
(* Earlier results: 120 states before round 10, then 720 states. All eleven sabotage configs failed as expected.
Replays caught partial deletion, loose-directory retry, and removal of lastLoaded.clear. No new runtime defect was found. *)
(* Earlier validation: 94 host integration, 56 unit, and 175 extension tests passed. Types and lint passed.
Rounds 7, 8, and 10 cost about 15, 10, and 10 minutes. Each used one agent and no delegates. *)
(* Simplification expectation: Reuse and retry failures must follow changes to the same disk and freshness state.
Remove reviewState and the independent cleanup state. Check source-error requests in a separate model. *)
(* Basis: https://lamport.azurewebsites.net/tla/book-02-02-27.pdf, sections 3.1 and 3.4.
Choose state and step granularity for the contract. Define values that follow from existing state. *)
(* Findings: The model passes 15 states. All nine recovery sabotage configs fail. Source retry passes five states.
Both retry sabotage configs fail. The shared state replaces expected-result labels. No new runtime defect was found. *)
(* Validation: 94 host integration, 56 unit, and 175 extension tests pass. Extension types and lint pass.
The prior regression tests provide runtime correspondence. Suppression counts do not increase. *)
(* Cost: About five minutes, one agent, no delegates. The rewrite changes abstraction, without a refinement-equivalence claim.
Gap: Concurrent builders, pending temporary files, and power-loss durability remain outside this model. *)
EXTENDS Naturals
CONSTANTS ClearFreshness, BundleFirst, RepairLoose, CommitSuccessOnly, EnvBeforeBundle,
          UseMemoryMirror, RecheckDirectory, ContinueCleanup, CurrentFormatOnly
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
RecoverySpec == RecoveryInit /\ [][RecoveryNext]_recoveryVars
FailedLoadIsRetryable == stage = "failed" => ~marked
PublishedEntryIsComplete == bundle = "ready" => env
PublishedDirectoryIsSafe == bundle = "ready" => safeDirectory
DeletedEntryCanRebuild == stage = "reloaded" => bundle = "ready"
CleanupDoesNotStop == stage # "stopped"
PartialCleanupInvalidatesEntry == stage = "cleared" => bundle = "absent"
LooseEntryCanRetry == stage = "retried" => bundle = "ready"
ClearedEntryReloads == stage = "staleReloaded" => bundle = "ready"
=============================================================================
