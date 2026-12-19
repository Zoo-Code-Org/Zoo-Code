------------------------- MODULE ApiConfiguration -------------------------
EXTENDS TLC
(***************************************************************************
Intent boundary: stale API target switches must reject before companion global writes.
Source: API.setConfiguration mutation callback. Sink: ContextProxy.setValues before active commit.
Expected: the late-freshness fault exposes global writes before rejection. Freshness is a revision-protocol oracle.
Two real API cases fail before the refactor. This is a known architecture gap, not a model discovery.
This property requires the combined revision layer; the standalone root has no cross-window arbitration.
Cost: target-switch/create inputs gain a freshness Boolean and one rejection action; two public API regressions replay it.
Current base passes in 128 states; late-freshness fault fails at 59 states. Both API cases fail before the refactor.
Other fault configs fail at 60, 114, 80, 104, 114, 101, 94 and 66 states. Earlier counts below are historical.
Review ratchet: imported globals must not send provider fields through the partial-write gate.
Source: applySettingsImport globalSettingsToPersist. Sink: ContextProxy.setValues before activation.
Expected: a valid acknowledged import completes even when a global key also belongs to the provider schema.
Known Claude #3093 finding in PR #3090's inherited import path. No new model discovery is claimed.
globalField is an overlapping input key. Import abstracts saved-copy acknowledgement and parser acceptance as oracles.
A providerless unavailable selection preserves live; a bound selection uses the imported profile, not global fields.
The real import replay has both bound and providerless cases. Both fail before the routing fix.
Cost: one Boolean input only for import, one action, two invariants and two real import cases.
Current results: base 100 states. Import-patch fault fails at 76; unbound-recovery fault fails at 49.
The other six faults fail at 45, 86, 58, 86, 73 and 66 states. All real import replays pass after filtering.
This is an added known finding. Earlier counts below record earlier model revisions.
Review ratchet: API name selection must not erase unavailable data with a providerless profile.
Source: API.setConfiguration and ContextProxy.commitProviderSettingsUnlocked. Sink: the active encrypted record.
Review: https://github.com/Zoo-Code-Org/Zoo-Code/pull/3090#issuecomment-7815217524
Expected: unavailable providerless selection is rejected. This is a known review finding, not a model discovery.
The binding validator is an oracle: an accepted providerless target has no credentials.
targetBound maps to the selected profile's apiProvider. available maps to the ContextProxy write gate.
Cost: one Boolean input for provider binding, one fault config and a public API regression table.
Results: base 76 states; unbound-recovery fault fails at 37. Both API replay cases fail before the fix.
The prior six faults fail at 33, 62, 46, 62, 61 and 54 states. This ratchet adds one known finding.
No new production defect was found by TLC. Import retains saved copies and skips ineligible activation.
Review #3090: a missing snapshot must not replace an existing named profile with a partial patch.
Review ratchet: hydration permits an empty seed only when all raw profiles are ID-only placeholders; raw parsing remains an oracle.
Review ratchet: reload completion precedes the mutation guard and named save under one mutex.
Expected: the missingLegacy input is rejected before writes; bootstrap remains outside this model.
CI ratchet: corrupt or unreadable raw profiles cannot authorize a new recovery name.
Expected: uncertain raw storage stays unchanged. Parsing and read errors remain oracles.
Cost: two input classes and six real name-probe cases; known review gap, no new production finding.
Source: API.setConfiguration. Sink: ContextProxy.setProviderSettings and saved profiles.
Expected: a name switch uses the target's credentials, never the previous name's key.
Failure: a secretless name switch copies the current key into the target profile.
Failure: a global-only update rewrites a separately updated named profile.
Schema validity and store acknowledgement are oracles. This models accepted updates.
Authored after the persisted Claude #3090 CI findings and production regression.
Cost: two-profile finite inputs, fault checks and the real API regression table.
Review ratchet: covered 0, added 5, gap 1 (cross-operation serialization stays external).
The prior ActiveProviderStorage named-save action cannot represent target selection.
CI ratchet: a schema-hidden raw name is not a new recovery profile. An unavailable active record accepts a saved target without changing its recovery values. TLC: base 62 states; cross-key, global-save, hidden-name, missing-legacy, preflight and repair faults fail at 29, 51, 35, 51, 50 and 43 states. The model does not prove the implementation or a cross-store transaction.
***************************************************************************)
CONSTANT Fault
VARIABLES kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved, phase
vars == <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved, phase>>
Work == [name |-> "work", destination |-> "w", key |-> "old-work"]
Target == [name |-> "target", destination |-> "t", key |-> targetKey]
InitialSaved == [work |-> [Work EXCEPT !.key = "new-work"], target |-> Target]
Init == /\ kind \in {"global", "same", "switch", "create", "repair", "missingLegacy", "import"} /\ targetKey \in {"target-key", ""}
        /\ rawName \in IF kind = "create" THEN {"absent", "hidden", "corrupt", "unreadable"} ELSE {"absent"}
        /\ targetBound \in IF kind \in {"switch", "import"} THEN BOOLEAN ELSE {TRUE}
        /\ (targetBound \/ targetKey = "")
        /\ globalField \in IF kind = "import" THEN BOOLEAN ELSE {FALSE}
        /\ available \in IF kind \in {"repair", "switch", "import"} THEN BOOLEAN ELSE {TRUE}
        /\ fresh \in IF kind \in {"switch", "create"} THEN BOOLEAN ELSE {TRUE}
        /\ companionGlobals = FALSE
        /\ live = Work /\ saved = InitialSaved /\ phase = IF kind = "missingLegacy" THEN "waiting" ELSE "ready"
Hydrate == /\ phase = "waiting" /\ phase' = "ready"
           /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved>>
Apply == /\ fresh /\ kind # "import" /\ (phase = "ready" \/ (phase = "waiting" /\ Fault = "preflight"))
         /\ (kind # "missingLegacy" \/ Fault \in {"missingLegacy", "preflight"})
         /\ (kind # "create" \/ rawName = "absent" \/ Fault = "hiddenName")
         /\ (kind # "switch" \/ available \/ targetBound \/ Fault = "unboundRecovery")
         /\ (kind # "repair" \/ available \/ Fault = "repairRecovery") /\ phase' = "applied"
         /\ live' = IF kind \in {"create", "repair"} THEN [Target EXCEPT !.key = "new-key"]
                    ELSE IF kind = "switch" THEN
                       IF Fault = "crossKey" THEN [Target EXCEPT !.key = live.key] ELSE Target
                    ELSE IF kind = "missingLegacy" THEN [Work EXCEPT !.key = ""] ELSE live
         /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, saved>>
Save == /\ phase = "applied" /\ phase' = "done"
        /\ saved' = IF kind # "global" \/ Fault = "globalSave"
                    THEN [saved EXCEPT ![live.name] = live] ELSE saved
        /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live>>
Reject == /\ kind # "import" /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, live, saved>>
Import == /\ kind = "import" /\ phase = "ready"
          /\ phase' = IF Fault = "importProviderPatch" /\ globalField /\ ~available THEN "failed" ELSE "done"
          /\ live' = IF phase' = "done" /\ (available \/ targetBound) THEN Target ELSE live
          /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, companionGlobals, rawName, available, saved>>
RejectStale == /\ kind \in {"switch", "create"} /\ ~fresh /\ phase = "ready"
               /\ phase' = "failed" /\ companionGlobals' = (Fault = "lateFreshness")
               /\ UNCHANGED <<kind, targetKey, targetBound, globalField, fresh, rawName, available, live, saved>>
Next == RejectStale \/ Import \/ Hydrate \/ Apply \/ Save \/ Reject
TargetSource == kind # "switch" \/ phase \in {"ready", "failed"} \/ live = Target
GlobalDoesNotSave == kind # "global" \/ saved = InitialSaved
HiddenNameStays == rawName = "absent" \/ (saved = InitialSaved /\ live = Work)
UnavailableRecoveryStays == kind # "repair" \/ available \/ (saved = InitialSaved /\ live = Work)
MissingLegacyStays == kind # "missingLegacy" \/ (saved = InitialSaved /\ live = Work)
UnboundRecoveryStays == kind # "switch" \/ available \/ targetBound \/ (saved = InitialSaved /\ live = Work)
ImportCompletes == kind # "import" \/ phase # "failed"
UnavailableImportStays == kind # "import" \/ available \/ targetBound \/ live = Work
NoStaleCompanionGlobals == fresh \/ ~companionGlobals
Spec == Init /\ [][Next]_vars
=============================================================================
