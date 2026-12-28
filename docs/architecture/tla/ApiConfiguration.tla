------------------------- MODULE ApiConfiguration -------------------------
EXTENDS TLC
(* Source: API.setConfiguration, task configuration.
   Sink: active profile, saved profile and companion settings. Parent #3070; review #6451633427. *)
(* Expected: a switch uses its named target, never the previous credentials. Globals do not rewrite profiles.
   Unavailable recovery data stays intact unless complete explicit selection or an eligible new name replaces it. *)
(* Queued requests resolve their target under the owner. Missing targets reject; name-only writes cannot relabel.
   Task name-only inputs select completely; inline inputs keep their name and acknowledged companion values. *)
(* Relabel-only requests already saved globals outside provider preparation.
   Their freshness input stays unchanged in that separate contract. *)
(* Schema acceptance, storage failures and cross-store rollback are oracles. Lock progress is in ProviderReset.
   This model covers finite inputs and state transitions, not the complete storage implementation. *)
(* Review 6453626953: task command-policy order remains covered.
   Managed Zoo sign-in no longer mutates configuration. Its request contract is in ZooSessionRecovery. *)
(* Simplification expectation: remove three refresh inputs, their actions and three fault configs.
   Preserve selection, task command policy, companion and freshness checks. Earlier base: 204 states; all 19 faults failed. *)
(* Gate cost: about 30 seconds. No new model finding; old refresh defects are removed by the managed contract.
   Ratchet: command-policy and companion checks retained; auth-copy rules move to ZooSessionRecovery. *)
(* #3112 F1: gap 1. Prose validation counts are outside this model. The document now uses the current gate log. *)
(* CodeRabbit 6468206845: added 2 outcomes for busy/fatal import and partial task-policy failure;
   covered 1 by TaskCommandPolicyAfterSelection. Error text is a gap, checked by real entry tests. *)
(* Reuse phase/live/commandPolicy and preserve acknowledged changes. No new variable.
   Earlier base: 218 states; all 24 faults failed in about 30 seconds. *)
(* Real import ready/busy/I/O cases and task failure cases replay these outcomes. No new state bug was found. *)
(* CodeRabbit 6470490196: added 1 launch correspondence gap. Split selection, policy wait and launch.
   Expect changed profile or same-name credentials to reject; unchanged selection must launch. *)
(* Base: 250 states; all 26 faults fail. Cost: about 30 seconds. Existing code failed four real launch cases.
   The unchanged case passed. This ratchet adds 1 outcome; model results do not prove the code. *)
(* Round 8 T1: covered 1 by TaskLaunchUsesSelection. The real state/same-values row rejects a stale-name read.
   No model action changes. The split getState reads remain an implementation oracle. *)
(* CodeRabbit 6470846431: added 2 outcomes for incumbent preservation and API eviction order.
   The constructor snapshot comment is covered by TaskLaunchUsesSelection. *)
(* Base: 260 states; all 30 faults fail in about 35 seconds. The real old-code tests failed 9 cases.
   Permission rejection also failed before the fix. One bounded incumbent record is independent of global selection. *)
(* Round 9 M1: gap 1. A stale test assertion is outside this model; the IPC test now delegates cleanup.
   The common-owner acceptance test remains. No model action changes. *)
(* Claude round10: added 1 companion-write ordering check. Provider preparation alone may precede handoff. *)
(* Mode schema validation is an input-oracle gap. Real entry tests accept valid modes and reject invalid modes before eviction. *)
(* CodeRabbit6472063360: added policy-after-handoff and captured identity checks.
   Expected: live policy, late identity and retained-incumbent faults fail.
   Base: 266 states; all 34 faults fail. Cost: about 35 seconds; four source faults fail assertions. *)
(* G1: late organization-policy denial is a second permission oracle at construction.
   Base: 282 states; all 35 fault configurations fail as expected. *)
(* Claude S1: gap 1. The permission oracle does not model list freshness.
   Real-validator accept/reject tests detect stale-list substitution and a deleted late check. *)
(* CodeRabbit6472873769: added 2 admission outcomes and 2 lock-order checks in TaskAdmission.
   Covered 1 invalid-mode rejection. Name/settings read coherence remains an oracle gap, checked by real owner tests. *)
(* Simplification: derive the input domain from the existing kind sets. Keep every input and invariant.
   Observed: unchanged 282 base states; all 35 faults fail. No new model finding. *)
(* CR6474334020: same-name credential changes are covered by TaskLaunchUsesSelection.
   The cached-snapshot fault fails the existing case. Base: 282 states; all 36 faults fail. No new variable. *)
(* CR6533344449: expect indexing-only changes to preserve named-start eligibility.
   Reuse kind and the unchanged profile oracle; compareIndexing must fail the accept invariant. *)
(* CR6533344449 policy finding: covered by taskLateDenied and LateDeniedStopsCreation.
   Refusal after handoff leaves no incumbent. This accepted trade-off is explicit in the storage contract. *)
(* Result: base298 passes; all37 faults fail. Cost: about45 seconds; no new model finding.
   Source replay: indexing and peer-interruption cases fail before the fix; all4 boundary cases pass after it. *)
CONSTANT Fault
VARIABLES incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved, phase
vars == <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved, phase>>
Work == [name |-> "work", destination |-> "w", key |-> "old-work"]
InitialIncumbent == [config |-> Work, name |-> "work", present |-> TRUE]
Target == [name |-> "target", destination |-> "t", key |-> targetKey]
ResolutionKinds == {"targetRace", "currentRace", "deletedTargetRace", "recreateTargetRace", "relabelRace", "namelessRace"}
LaunchKinds == {"taskLaunchRace", "taskLaunchSameName", "taskLaunchUnchanged", "taskIndexOnly", "taskLaunchSameValues", "taskDenied", "taskLateDenied"}
TaskKinds == LaunchKinds \cup {"taskSelect", "taskMissing", "taskMissingValues", "taskPolicyFailure"}
ImportKinds == {"import", "importBusy", "importFatal"}
LatestTarget == [Target EXCEPT !.key = "new-target"]
InitialSaved == [work |-> [Work EXCEPT !.key = "new-work"], target |-> Target]
Init == /\ kind \in TaskKinds \cup ResolutionKinds \cup ImportKinds \cup
                     {"global", "same", "switch", "create", "repair", "missingLegacy", "sameProviderChange"} /\ targetKey \in {"target-key", ""}
        /\ rawName \in IF kind = "create" THEN {"absent", "hidden", "corrupt", "unreadable"} ELSE {"absent"}
        /\ targetBound \in IF kind \in {"switch", "import"} THEN BOOLEAN ELSE {TRUE}
        /\ (targetBound \/ targetKey = "")
        /\ globalField \in IF kind = "import" THEN BOOLEAN ELSE {FALSE}
        /\ available \in IF kind \in {"repair", "switch", "import"} THEN BOOLEAN ELSE {TRUE}
        /\ fresh \in IF kind \in {"switch", "create"} THEN BOOLEAN ELSE {TRUE}
        /\ incumbent = InitialIncumbent /\ commandPolicy = FALSE /\ companionGlobals = FALSE
        /\ live = Work /\ saved = InitialSaved /\ phase = IF kind = "missingLegacy" THEN "waiting" ELSE IF kind \in ResolutionKinds THEN "resolution-wait" ELSE "ready"
Hydrate == /\ phase = "waiting" /\ phase' = "ready"
           /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved>>
Apply == /\ fresh /\ kind \notin ImportKinds /\ kind \notin TaskKinds /\ (phase = "ready" \/ (phase = "waiting" /\ Fault = "preflight"))
         /\ (kind # "missingLegacy" \/ Fault \in {"missingLegacy", "preflight"})
         /\ (kind # "create" \/ rawName = "absent" \/ Fault = "hiddenName")
         /\ (kind # "switch" \/ available \/ targetBound \/ Fault = "unboundRecovery")
         /\ (kind # "repair" \/ available \/ Fault = "repairRecovery") /\ phase' = "applied"
         /\ live' = IF kind \in {"create", "repair"} THEN [Target EXCEPT !.key = "new-key"]
                    ELSE IF kind = "switch" THEN
                       IF Fault = "crossKey" THEN [Target EXCEPT !.key = live.key] ELSE Target
                    ELSE IF kind = "missingLegacy" \/ (kind = "sameProviderChange" /\ Fault = "clearSameSeed") THEN [Work EXCEPT !.key = ""] ELSE live
         /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, saved>>
Save == /\ phase = "applied" /\ phase' = "done"
        /\ saved' = IF kind # "global" \/ Fault = "globalSave"
                    THEN [saved EXCEPT ![live.name] = live] ELSE saved
        /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live>>
Reject == /\ kind \notin ImportKinds /\ kind \notin TaskKinds /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved>>
Import == /\ kind \in ImportKinds /\ phase = "ready"
          /\ phase' = IF (kind = "importBusy" /\ Fault = "failBusyImport") \/
                           (kind = "importFatal" /\ Fault # "swallowFatalImport") \/
                           (Fault = "importProviderPatch" /\ globalField /\ ~available) THEN "failed" ELSE "done"
          /\ live' = IF phase' = "done" /\ (available \/ targetBound) /\
                         (kind = "import" \/ (kind = "importBusy" /\ Fault = "bypassImportLock")) THEN Target ELSE live
          /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, saved>>
RejectStale == /\ kind \in {"switch", "create"} /\ ~fresh /\ phase = "ready"
               /\ phase' = "failed" /\ companionGlobals' = (Fault = "lateFreshness")
               /\ UNCHANGED <<incumbent, commandPolicy, kind, targetKey, targetBound, globalField, fresh, rawName, available, live, saved>>
ResolutionPeerChange ==
  /\ kind \in ResolutionKinds /\ phase = "resolution-wait" /\ phase' = "resolution-locked"
  /\ live' = IF kind \in {"currentRace", "relabelRace", "namelessRace"} THEN Target ELSE live
  /\ saved' = CASE kind = "targetRace" -> [saved EXCEPT !.target = LatestTarget]
                  [] kind \in {"deletedTargetRace", "recreateTargetRace"} -> [saved EXCEPT !.target = "missing"]
                  [] OTHER -> saved
  /\ companionGlobals' = IF kind = "relabelRace" THEN TRUE ELSE companionGlobals
  /\ fresh' \in IF kind = "relabelRace" THEN {fresh} ELSE {fresh,FALSE}
  /\ UNCHANGED <<incumbent, commandPolicy, kind,targetKey,targetBound,globalField,rawName,available>>
ResolveAndApply ==
  /\ kind \in ResolutionKinds /\ phase = "resolution-locked"
  /\ phase' = IF (~fresh /\ Fault # "latePreparedFreshness") \/ (kind = "deletedTargetRace" /\ Fault # "earlyTargetRead") \/
                  (kind = "relabelRace" /\ Fault # "unsafeRelabel") THEN "failed" ELSE "done"
  /\ live' = IF phase' = "failed" THEN live
              ELSE IF kind \in {"targetRace", "deletedTargetRace"}
                   THEN IF Fault = "earlyTargetRead" THEN Target ELSE saved.target
              ELSE IF kind = "recreateTargetRace" THEN [Target EXCEPT !.key = "explicit-key"]
              ELSE IF kind = "relabelRace" THEN [live EXCEPT !.name = "work"]
              ELSE IF kind = "namelessRace" THEN [(IF Fault = "earlyCurrentRead" THEN Work ELSE live) EXCEPT !.key = "request-key"]
              ELSE [(IF Fault = "earlyBranchChoice" THEN live ELSE saved.work) EXCEPT !.key = "request-key"]
  /\ saved' = IF phase' = "failed" THEN saved ELSE [saved EXCEPT ![live'.name] = live']
  /\ companionGlobals' = IF ~fresh /\ Fault = "latePreparedFreshness" THEN TRUE ELSE companionGlobals
  /\ UNCHANGED <<incumbent, commandPolicy, kind,targetKey,targetBound,globalField,fresh,rawName,available>>
ResolvedRequestedName == kind \notin ResolutionKinds \/ phase # "done" \/
                         live.name = (IF kind \in {"currentRace", "relabelRace"} THEN "work" ELSE "target")
ResolvedLatestNamedKey == kind # "targetRace" \/ phase # "done" \/
                         (live.key = "new-target" /\ saved.target.key = "new-target")
DeletedTargetStaysMissing == kind # "deletedTargetRace" \/ phase \notin {"failed", "done"} \/
                            (live = Work /\ saved.target = "missing")
OtherSavedProfileStays == kind # "currentRace" \/ phase # "done" \/ saved.target = Target
RelabelKeepsObservedProfile == kind # "relabelRace" \/ phase \notin {"failed", "done"} \/
                              (live = Target /\ saved = InitialSaved /\ companionGlobals)
NamelessKeepsOtherProfile == kind # "namelessRace" \/ phase # "done" \/ saved.work = InitialSaved.work
ApplyTask == /\ kind \in (TaskKinds \ LaunchKinds) /\ phase = "ready"
             /\ phase' = IF kind = "taskPolicyFailure" THEN "policy-failed"
                           ELSE IF kind = "taskSelect" /\ Fault # "earlyTaskNamePatch" THEN "done" ELSE "failed"
             /\ live' = IF kind = "taskPolicyFailure" THEN IF Fault = "rollbackTaskProfile" THEN Work ELSE Target
                        ELSE IF kind = "taskSelect" /\ phase' = "done" THEN Target
                        ELSE IF kind = "taskMissingValues" THEN
                          [(IF Fault = "stripTaskPatchName" THEN Work ELSE Target) EXCEPT !.key = "inline-key"]
                        ELSE live
             /\ companionGlobals' = IF phase' = "failed" THEN (Fault = "earlyTaskCompanions") ELSE (Fault # "skipTaskCompanions")
             /\ commandPolicy' \in IF kind = "taskPolicyFailure" THEN BOOLEAN
                                    ELSE {phase' = "done" \/ Fault = "earlyTaskCommandPolicy"}
             /\ incumbent' = IF kind = "taskPolicyFailure" /\ Fault # "keepPolicyIncumbent"
                              THEN [incumbent EXCEPT !.present = FALSE] ELSE incumbent
             /\ UNCHANGED <<kind,targetKey,targetBound,globalField,fresh,rawName,available,saved>>
TaskCompanionsSaved == kind \notin TaskKinds \/ phase \notin {"done", "policy-failed", "task-created"} \/ companionGlobals
RejectedTaskKeepsCompanions == kind \notin TaskKinds \/ phase # "failed" \/ ~companionGlobals
TaskSelectionCompletes == kind # "taskSelect" \/ phase # "failed"
MissingTaskSelectionStays == kind # "taskMissing" \/ live = Work
InlineTaskNameStays == kind # "taskMissingValues" \/ phase # "failed" \/ live.name = "target"
SameProfileKeepsInactiveKey == kind # "sameProviderChange" \/ live.key = Work.key
RecreatedTargetUsesExplicitKey == kind # "recreateTargetRace" \/ phase # "done" \/ live.key = "explicit-key"
TaskCommandPolicyAfterSelection == kind \notin (TaskKinds \ LaunchKinds) \/ phase # "failed" \/ ~commandPolicy
StartAfterPolicyFailure == /\ kind = "taskPolicyFailure" /\ phase = "policy-failed" /\ Fault = "startAfterPolicyFailure"
                           /\ phase' = "task-created"
                           /\ UNCHANGED <<incumbent, commandPolicy,kind,targetKey,targetBound,globalField,fresh,companionGlobals,rawName,available,live,saved>>
PolicyFailureEvicted == kind # "taskPolicyFailure" \/ phase # "policy-failed" \/ ~incumbent.present
TaskPolicyFailureStopsCreation == kind # "taskPolicyFailure" \/ phase # "task-created"
TaskPolicyFailureKeepsSelection == kind # "taskPolicyFailure" \/ phase # "policy-failed" \/ live = Target
DeferredImportKeepsActive == kind \notin {"importBusy", "importFatal"} \/ live = Work
FatalImportFails == kind # "importFatal" \/ phase # "done"
PrepareLaunch == /\ kind \in LaunchKinds /\ phase = "ready" /\ phase' = "selected"
                 /\ live' = Target /\ companionGlobals' = (Fault = "earlyTaskCompanions")
                 /\ UNCHANGED <<incumbent, commandPolicy,kind,targetKey,targetBound,globalField,fresh,rawName,available,saved>>
PeerDuringPolicy == /\ kind \in LaunchKinds /\ phase = "selected" /\ phase' = "launch-ready"
                    /\ commandPolicy' = (Fault = "incumbentPolicy")
                    /\ live' = CASE kind = "taskLaunchRace" -> Work
                                    [] kind = "taskLaunchSameName" -> LatestTarget
                                    [] kind = "taskLaunchSameValues" -> [Target EXCEPT !.name = "work"]
                                    [] OTHER -> live
                    /\ UNCHANGED <<incumbent, kind,targetKey,targetBound,globalField,fresh,companionGlobals,rawName,available,saved>>
LaunchTask == /\ kind \in LaunchKinds /\ phase = "launch-ready"
              /\ phase' = IF ((live = Target /\ Fault # "rejectUnchangedLaunch" /\ ~(kind = "taskIndexOnly" /\ Fault = "compareIndexing")) \/ Fault = "ignoreLaunchSelection" \/ (Fault = "cachedLaunchSnapshot" /\ kind = "taskLaunchSameName")) /\
                              (kind # "taskDenied" \/ Fault = "lateTaskPermission") THEN "handoff" ELSE "failed"
              /\ UNCHANGED <<incumbent, commandPolicy,kind,targetKey,targetBound,globalField,fresh,companionGlobals,rawName,available,live,saved>>
TaskLaunchUsesSelection == kind \notin LaunchKinds \/
  ((phase # "handoff" \/ live = Target) /\
   (phase # "task-created" \/ (incumbent.config = Target /\ incumbent.name = Target.name)))
UnchangedTaskLaunches == kind \notin {"taskLaunchUnchanged", "taskIndexOnly"} \/ phase # "failed"
TaskSetupEffect ==
  /\ kind \in TaskKinds /\ phase = "ready"
  /\ Fault \in {"retargetIncumbent", "relabelIncumbent", "earlyAdapterEviction"}
  /\ (Fault = "earlyAdapterEviction" \/ kind \notin {"taskMissing", "taskMissingValues"})
  /\ incumbent' = CASE Fault = "retargetIncumbent" -> [incumbent EXCEPT !.config = Target]
                         [] Fault = "relabelIncumbent" -> [incumbent EXCEPT !.name = "target"]
                         [] OTHER -> [incumbent EXCEPT !.present = FALSE]
  /\ live' = IF Fault = "earlyAdapterEviction" THEN live ELSE Target
  /\ UNCHANGED <<commandPolicy,kind,targetKey,targetBound,globalField,fresh,companionGlobals,rawName,available,saved,phase>>
TaskSetupKeepsIncumbent == phase \in {"handoff", "policy", "policy-failed", "post-handoff-failed", "task-created"} \/ incumbent = InitialIncumbent
DeniedTaskKeepsIncumbent == kind # "taskDenied" \/ phase \notin {"handoff", "task-created"}
(* The replacement record uses the captured selection. Global peers may change during handoff. *)
TaskPolicy == /\ kind \in LaunchKinds /\ phase = "handoff" /\ phase' = "policy"
              /\ incumbent' = [incumbent EXCEPT !.present = FALSE] /\ commandPolicy' = TRUE
              /\ companionGlobals' = TRUE
              /\ live' \in {live, Work}
              /\ UNCHANGED <<kind,targetKey,targetBound,globalField,fresh,rawName,available,saved>>
IncumbentPolicyStays == kind \notin LaunchKinds \/ phase \notin {"selected", "launch-ready", "failed"} \/ ~commandPolicy
LateDeniedStopsCreation == kind # "taskLateDenied" \/ phase # "task-created"
ConstructTask == /\ kind \in LaunchKinds /\ phase = "policy"
                 /\ phase' = IF kind = "taskLateDenied" /\ Fault # "ignoreLateTaskPermission" THEN "post-handoff-failed" ELSE "task-created"
                 /\ incumbent' = IF phase' = "post-handoff-failed" THEN incumbent
                                  ELSE [config |-> Target, name |-> IF Fault = "lateTaskIdentity" THEN live.name ELSE Target.name, present |-> TRUE]
                 /\ UNCHANGED <<commandPolicy,kind,targetKey,targetBound,globalField,fresh,companionGlobals,rawName,available,live,saved>>
Next == TaskPolicy \/ ConstructTask \/ TaskSetupEffect \/ PrepareLaunch \/ PeerDuringPolicy \/ LaunchTask \/ StartAfterPolicyFailure \/ ApplyTask \/ ResolutionPeerChange \/ ResolveAndApply \/ RejectStale \/ Import \/ Hydrate \/ Apply \/ Save \/ Reject
TargetSource == kind # "switch" \/ phase \in {"ready", "failed"} \/ live = Target
GlobalDoesNotSave == kind # "global" \/ saved = InitialSaved
HiddenNameStays == rawName = "absent" \/ (saved = InitialSaved /\ live = Work)
UnavailableRecoveryStays == kind # "repair" \/ available \/ (saved = InitialSaved /\ live = Work)
MissingLegacyStays == kind # "missingLegacy" \/ (saved = InitialSaved /\ live = Work)
UnboundRecoveryStays == kind # "switch" \/ available \/ targetBound \/ (saved = InitialSaved /\ live = Work)
ImportCompletes == kind \notin {"import", "importBusy"} \/ phase # "failed"
UnavailableImportStays == kind # "import" \/ available \/ targetBound \/ live = Work
NoStaleCompanionGlobals == fresh \/ ~companionGlobals
Spec == Init /\ [][Next]_vars
=============================================================================
