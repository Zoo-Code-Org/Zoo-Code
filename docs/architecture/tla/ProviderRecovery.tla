------------------------- MODULE ProviderRecovery -------------------------
EXTENDS TLC
(***************************************************************************
Intent refactor: callers declare edit, select, save or create; the owner decides permission before callbacks.
Expected: decision faults expose both rejected valid selections and permitted destructive edits.
Source: ContextProxy.assertProviderMutationAllowed. Sink: mutation callback supporting writes.
Profile binding, raw name absence, target equality and metadata reads remain input oracles.
Cost: one finite decision table and real mutation-entry regressions. Base passes in 136 states.
Authority, automatic, metadata and selection-as-edit faults fail at 86, 86, 72 and 89 states.
The first draft did not advance rejected decisions; its selection fault passed vacuously. The assignment was corrected.
No new production bug was discovered by the model. Source tests cover the same accepted and rejected inputs.
Domain ratchet: metadata reads must succeed before a supporting profile write.
Read success is an oracle. Known finding and real caller tests replay the failed preflight.
Source: ContextProxy.withProviderSettingsMutation and ordinary active writes.
Sink: encrypted active record and supporting profile writes.
Expected: expose an ordinary save after an unreadable load.
Failure: an ordinary edit destroys a record that the window did not load.
Invariant: only explicit complete recovery can write from unavailable state.
Cost: finite entry-point model and production guard tests.
Results: base passes in 42 states; authority and metadata faults fail at 33 states.
Findings: automatic-restore authority added after Claude #3093 review.
Root ratchet: Claude #3090 full-save finding promotes this fence to the root.
Expected: supporting named-profile writes must be blocked before an unavailable save.
Real webview upsert tests check rejection and new-name recovery.
Claude ratchet: added rename, delete, inactive and named-save entries before supporting writes.
Real manager tests assert unchanged raw bytes on rejection and valid writes on acceptance.
Review ratchet #3093: covered 1, added 1, gap 1 (raw named-profile rewriting).
Raw profile names and schema results are oracles. Tests check those helpers.
***************************************************************************)
CONSTANT Fault
VARIABLES readable, metadataReadable, entry, bound, rawNew, unchangedTarget, attempted, written
vars == <<readable, metadataReadable, entry, bound, rawNew, unchangedTarget, attempted, written>>
ProfileEntries == {"selection", "new", "save"}
Intent == CASE entry = "selection" -> IF Fault = "selectionAsEdit" THEN "edit" ELSE "select"
            [] entry = "new" -> "create" [] entry = "save" -> "save" [] OTHER -> "edit"
Init == /\ readable \in BOOLEAN /\ metadataReadable \in BOOLEAN
        /\ entry \in {"patch", "selection", "new", "automatic", "rename", "save", "delete", "inactive"}
        /\ bound \in IF entry \in ProfileEntries THEN BOOLEAN ELSE {FALSE}
        /\ rawNew \in IF entry \in {"new", "save"} THEN BOOLEAN ELSE {FALSE}
        /\ unchangedTarget \in IF entry = "selection" THEN BOOLEAN ELSE {TRUE}
        /\ attempted = FALSE /\ written = FALSE
Permitted == CASE Intent = "create" -> bound /\ rawNew
                [] Intent = "select" -> readable \/ (bound /\ unchangedTarget)
                [] Intent = "save" -> readable \/ (bound /\ rawNew)
                [] OTHER -> readable
Attempt == /\ ~attempted /\ attempted' = TRUE
           /\ written' = ((metadataReadable \/ Fault = "metadata") /\
                (Permitted \/ Fault = "unguarded" \/ (Fault = "automatic" /\ entry = "automatic")))
           /\ UNCHANGED <<readable, metadataReadable, entry, bound, rawNew, unchangedTarget>>
MetadataBeforeSupportingWrites == written => metadataReadable
PreserveUnknown == written => readable \/ (entry = "selection" /\ bound /\ unchangedTarget)
                                      \/ (entry \in {"new", "save"} /\ bound /\ rawNew)
DecisionMatchesIntent == attempted =>
  (written = (metadataReadable /\ CASE entry = "new" -> bound /\ rawNew
                                  [] entry = "selection" -> readable \/ (bound /\ unchangedTarget)
                                  [] entry = "save" -> readable \/ (bound /\ rawNew)
                                  [] OTHER -> readable))
Next == Attempt
Spec == Init /\ [][Next]_vars
=============================================================================
