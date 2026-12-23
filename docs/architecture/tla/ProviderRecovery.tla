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
Results: base72; automatic46, denied-placeholder49, metadata38 and unguarded46 faults fail.
Findings: automatic-restore authority added after Claude #3093 review.
Root ratchet: Claude #3090 full-save finding promotes this fence to the root.
Expected: supporting named-profile writes must be blocked before an unavailable save.
Real webview upsert tests check rejection and new-name recovery.
Claude ratchet: added rename, delete, inactive and named-save entries before supporting writes.
Real manager tests assert unchanged raw bytes on rejection and valid writes on acceptance.
Review ratchet #3093: covered 1, added 1, gap 1 (raw named-profile rewriting).
Raw profile names and schema results are oracles. Tests check those helpers.
Claude #3094 F2: added an empty named slot with an explicit bound provider.
PlaceholderCanSave rejects the old rule that blocks Welcome onboarding.
Cost: one attempted-write flag and one entry value; parser details stay in tests.
***************************************************************************)
CONSTANT Fault
VARIABLES readable, metadataReadable, entry, written, attempted
vars == <<readable, metadataReadable, entry, written, attempted>>
Init == /\ readable \in BOOLEAN /\ metadataReadable \in BOOLEAN
        /\ entry \in {"patch", "selection", "new", "placeholder", "automatic", "rename", "save", "delete", "inactive"}
        /\ written = FALSE /\ attempted = FALSE
Permitted == readable \/ entry \in {"selection", "new"}
             \/ (entry = "placeholder" /\ Fault # "denyPlaceholder")
             \/ Fault = "unguarded" \/ (Fault = "automatic" /\ entry = "automatic")
Save == /\ ~attempted /\ attempted' = TRUE
        /\ written' = ((metadataReadable \/ Fault = "metadata") /\ Permitted)
        /\ UNCHANGED <<readable, metadataReadable, entry>>
MetadataBeforeSupportingWrites == written => metadataReadable
Next == Save
PreserveUnknown == written => readable \/ entry \in {"selection", "new", "placeholder"}
PlaceholderCanSave == (attempted /\ metadataReadable /\ entry = "placeholder") => written
Spec == Init /\ [][Next]_vars
=============================================================================
