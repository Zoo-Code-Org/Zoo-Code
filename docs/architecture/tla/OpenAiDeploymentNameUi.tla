---- MODULE OpenAiDeploymentNameUi ----
\* Sources: SettingsView receives currentApiConfigName; useOptionalField in OpenAI.tsx receives cached values.
\* Sinks: ApiOptions key resets local state; useOptionalField selects the checkbox and input row.
\* Failure: a different profile with an equal empty value keeps the previous checked box.
\* Rules: SavedNameVisible and SwitchSyncs. Expect NoSync to fail after Check, Switch.
\* Review ratchet: PR #2507 supplied review items #1-12; thread URLs were not supplied.
\* Added: #2, #3 profile identity. Gaps: #4-8 test adequacy and request normalization.
\* Gaps: #1, #9 pixels; #10, #11 spec evidence; #12 PR text.
\* Counts: 0 covered, 2 added, 10 gap. Rules were updated after reading the review.
\* Finite-domain property replay: SettingsView.profile-switch.spec.tsx enumerates source values and target values.
\* OpenAI.spec.tsx replays external changes and local input. No new bug is expected beyond #2.
\* Scope: two profiles and empty/nonempty values. Import/Discard only sync when the value changes.
\* Equal-value import/Discard keep a local checked box. Save and request paths are outside this model.
\* Cost: one profile variable is needed to distinguish a switch from typing. Agent time is not measured.
\* check.sh: fixed passes (6 states); NoSync fails (6 states). No other failure was found.
\* Replay: removing the key fails 2 of 8 cases; removing setWritten(current) fails both empty/saved/empty cases.
\* Fixed replay: 65 UI tests pass. TLC takes under 2 seconds. The model does not prove the code correct.

CONSTANT Sync
VARIABLES profile, hasName, selected
vars == <<profile, hasName, selected>>
TypeOK == profile \in {0, 1} /\ hasName \in BOOLEAN /\ selected \in BOOLEAN
Init == profile = 0 /\ hasName \in BOOLEAN /\ selected = hasName

\* A changed key mounts ApiOptions again. Without the key, only changed values reset the hook.
Switch(n) ==
    /\ profile' = IF profile = 0 THEN 1 ELSE 0
    /\ hasName' = n
    /\ selected' = IF Sync \/ n # hasName THEN n ELSE selected

\* An external value change resets the hook. An equal value does not change local state.
External(n) ==
    /\ hasName' = n
    /\ selected' = IF n # hasName THEN n ELSE selected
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
