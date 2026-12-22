---- MODULE OpenAiDeploymentNameUi ----
\* Sources: SettingsView receives currentApiConfigName; useOptionalField in OpenAI.tsx receives cached values.
\* Sinks: ApiOptions key resets local state; useOptionalField selects the checkbox and input row.
\* Failure: a different profile with an equal empty value keeps the previous checked box.
\* Failure: an external saved name stays hidden when the checkbox does not follow changed values.
\* Rules: SwitchSyncs and SavedNameVisible. Expect NoSync and ReadOnce to fail, respectively.
\* Review ratchet: PR #2507; review summaries supplied no thread URLs.
\* Earlier round: 0 covered, 2 added, 10 gap. Added profile identity and switch selection.
\* Earlier gaps: missing baselines, return-to-empty and base URL tests, toggle assertions, request trim tests,
\* completePrompt empty tests, fixture text, stale rule comments, spec evidence, and PR text.
\* Current round: 1 covered, 1 added, 3 gap. Covered unchanged-profile local edits via Check and Type.
\* Added: independent Follow sabotage for external saved-name visibility.
\* Gaps: header evidence, distinct saved test values and message delivery, rename with reused cached identity.
\* Rules were updated after reading the reviews. No new code bug is expected from this model change.
\* Finite-domain replay: SettingsView.profile-switch.spec.tsx enumerates source and target values.
\* OpenAI.spec.tsx replays external changes and local input; unchanged-profile tests edit the API key.
\* PR #3171 replay: A duplicate ApiOptions mock removed the checkbox in ten Windows cases.
\* Keep the single factory that renders OpenAI. The existing invariants cover profile behavior.
\* Mock selection is outside the model (1 gap). The existing webview test detects this failure.
\* PR #3171 review finding 1: The MCP mock must resolve to the SettingsView import.
\* Module resolution is outside the model (1 gap). The replay makes McpView throw.
\* The old mock loads McpView and fails. The fixed mock passes all ten cases.
\* Scope: two profiles and empty/nonempty values. Import/Discard only sync when the value changes.
\* Equal-value import/Discard keep a local checked box. Save and request paths are outside this model.
\* Rename does not update cached identity. Rename then recreate the old name can keep a checked empty box.
\* Rename and name reuse are outside this model; Switch assumes a changed cached profile identity.
\* Cost: one profile variable distinguishes a switch from typing. Agent time is not measured.
\* check.sh: fixed passes (6 states); NoSync fails SwitchSyncs (6); ReadOnce fails SavedNameVisible (5).
\* Replay: removing the key fails 2 of 10 profile tests. Ignoring external selection fails 6 of 14 hook tests.
\* Fixed replay: 67 UI tests pass. TLC takes under 3 seconds. No new code bug or false alarm was found.
\* The model does not prove the code correct.

CONSTANTS Sync, Follow
VARIABLES profile, hasName, selected
vars == <<profile, hasName, selected>>
TypeOK == profile \in {0, 1} /\ hasName \in BOOLEAN /\ selected \in BOOLEAN
Init == profile = 0 /\ hasName \in BOOLEAN /\ selected = hasName

\* A changed key mounts ApiOptions again. Without the key, only changed values reset the hook.
Switch(n) ==
    /\ profile' = IF profile = 0 THEN 1 ELSE 0
    /\ hasName' = n
    /\ selected' = IF Sync \/ (Follow /\ n # hasName) THEN n ELSE selected

\* An external value change resets the hook. An equal value does not change local state.
External(n) ==
    /\ hasName' = n
    /\ selected' = IF Follow /\ n # hasName THEN n ELSE selected
    /\ UNCHANGED profile

Check == ~selected /\ selected' = TRUE /\ UNCHANGED <<profile, hasName>>
Uncheck == selected /\ selected' = FALSE /\ hasName' = FALSE /\ UNCHANGED profile
Type(n) == selected /\ hasName' = n /\ UNCHANGED <<profile, selected>>
Next == \/ \E n \in BOOLEAN : Switch(n) \/ External(n) \/ Type(n)
        \/ Check
        \/ Uncheck
Spec == Init /\ [][Next]_vars
SavedNameVisible == hasName => selected

\* Only a profile change requires the new value to set the checkbox.
SwitchSyncs == [][profile' # profile => selected' = hasName']_vars
====
