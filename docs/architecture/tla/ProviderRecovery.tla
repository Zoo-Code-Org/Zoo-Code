------------------------- MODULE ProviderRecovery -------------------------
EXTENDS TLC
(***************************************************************************
Claude combined ratchet: covered 1 by DecisionMatchesIntent; the operation table
now permits bound saves into empty or id-only slots. No new state is needed.
Review #3112 issuecomment-7847342615: covered 1 by DecisionMatchesIntent, gap 1 for the import wrapper result.
Source: selectImportedProviderSettings. Sink: boolean result and committed active record.
The model covers selection eligibility, but has no JavaScript wrapper return or exception channel.
Expected: real wrapper tests reject true or throw in place of false, and require accepted selections to commit.
Cost: four available/bound cases and one stale-conflict case. No new model state or runtime behavior.
Result: all five wrapper cases pass and reject four deliberate wrapper faults. The three affected suites pass 105 tests.
The earlier intent model had 136 states; the current empty-slot ratchet is recorded below. No new production finding.
Claude #3112 ratchet: covered 1 by DecisionMatchesIntent. The import fixture now contains its saved target.
Expected: replacing select intent with save must reject valid unavailable-state recovery and fail the real wrapper test.
Result: the select-as-save mutation fails the bound unavailable case. Base and all four model faults are unchanged.
Intent refactor: callers declare edit, select, save or create; the owner decides permission before callbacks.
Expected: decision faults expose both rejected valid selections and permitted destructive edits.
Source: ContextProxy.assertProviderMutationAllowed. Sink: mutation callback supporting writes.
Profile binding, raw name absence, target equality and metadata reads remain input oracles.
Cost: one finite decision table and real mutation-entry regressions. Base passes in 152 states.
Authority, automatic, metadata, selection and denied-placeholder faults fail at 96, 96, 80, 99 and 108 states.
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
Prefix result: base72; automatic46, denied-placeholder49, metadata38 and unguarded46 faults fail.
Findings: automatic-restore authority added after Claude #3093 review.
Root ratchet: Claude #3090 full-save finding promotes this fence to the root.
Expected: supporting named-profile writes must be blocked before an unavailable save.
Real webview upsert tests check rejection and new-name recovery.
Claude ratchet: added rename, delete, inactive and named-save entries before supporting writes.
Real manager tests assert unchanged raw bytes on rejection and valid writes on acceptance.
Review ratchet #3093: covered 1, added 1, gap 1 (raw named-profile rewriting).
Raw profile names and schema results are oracles. Tests check those helpers.
Claude #3094 F2: added an empty named slot with an explicit bound provider.
DecisionMatchesIntent includes empty-slot saves and rejects the old Welcome rule.
Cost: one raw-empty input flag for save; parser details stay in tests.
***************************************************************************)
CONSTANT Fault
VARIABLES readable, metadataReadable, entry, bound, rawNew, rawEmpty, unchangedTarget, attempted, written
vars == <<readable, metadataReadable, entry, bound, rawNew, rawEmpty, unchangedTarget, attempted, written>>
ProfileEntries == {"selection", "new", "save"}
Intent == CASE entry = "selection" -> IF Fault = "selectionAsEdit" THEN "edit" ELSE "select"
            [] entry = "new" -> "create" [] entry = "save" -> "save" [] OTHER -> "edit"
Init == /\ readable \in BOOLEAN /\ metadataReadable \in BOOLEAN
        /\ entry \in {"patch", "selection", "new", "automatic", "rename", "save", "delete", "inactive"}
        /\ bound \in IF entry \in ProfileEntries THEN BOOLEAN ELSE {FALSE}
        /\ rawNew \in IF entry \in {"new", "save"} THEN BOOLEAN ELSE {FALSE}
        /\ rawEmpty \in IF entry = "save" /\ ~rawNew THEN BOOLEAN ELSE {FALSE}
        /\ unchangedTarget \in IF entry = "selection" THEN BOOLEAN ELSE {TRUE}
        /\ attempted = FALSE /\ written = FALSE
Permitted == CASE Intent = "create" -> bound /\ rawNew
                [] Intent = "select" -> readable \/ (bound /\ unchangedTarget)
                [] Intent = "save" -> readable \/ (bound /\ (rawNew \/ (rawEmpty /\ Fault # "denyPlaceholder")))
                [] OTHER -> readable
Attempt == /\ ~attempted /\ attempted' = TRUE
           /\ written' = ((metadataReadable \/ Fault = "metadata") /\
                (Permitted \/ Fault = "unguarded" \/ (Fault = "automatic" /\ entry = "automatic")))
           /\ UNCHANGED <<readable, metadataReadable, entry, bound, rawNew, rawEmpty, unchangedTarget>>
MetadataBeforeSupportingWrites == written => metadataReadable
PreserveUnknown == written => readable \/ (entry = "selection" /\ bound /\ unchangedTarget)
                                      \/ (entry = "new" /\ bound /\ rawNew)
                                      \/ (entry = "save" /\ bound /\ (rawNew \/ rawEmpty))
DecisionMatchesIntent == attempted =>
  (written = (metadataReadable /\ CASE entry = "new" -> bound /\ rawNew
                                  [] entry = "selection" -> readable \/ (bound /\ unchangedTarget)
                                  [] entry = "save" -> readable \/ (bound /\ (rawNew \/ rawEmpty))
                                  [] OTHER -> readable))
Next == Attempt
Spec == Init /\ [][Next]_vars
=============================================================================
