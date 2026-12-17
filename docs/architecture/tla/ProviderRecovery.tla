------------------------- MODULE ProviderRecovery -------------------------
EXTENDS TLC
(***************************************************************************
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
VARIABLES readable, metadataReadable, entry, written
vars == <<readable, metadataReadable, entry, written>>
Init == /\ readable \in BOOLEAN /\ metadataReadable \in BOOLEAN /\ entry \in {"patch", "selection", "new", "automatic", "rename", "save", "delete", "inactive"} /\ written = FALSE
Save == /\ ~written /\ (metadataReadable \/ Fault = "metadata") /\ (readable \/ entry \in {"selection", "new"} \/ Fault = "unguarded" \/ (Fault = "automatic" /\ entry = "automatic"))
        /\ written' = TRUE /\ UNCHANGED <<readable, metadataReadable, entry>>
MetadataBeforeSupportingWrites == written => metadataReadable
Next == Save
PreserveUnknown == written => readable \/ entry \in {"selection", "new"}
Spec == Init /\ [][Next]_vars
=============================================================================
