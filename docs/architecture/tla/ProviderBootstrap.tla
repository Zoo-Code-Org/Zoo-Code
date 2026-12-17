----------------------- MODULE ProviderBootstrap -----------------------
EXTENDS TLC
(***************************************************************************
Source: loadActiveProviderSettings. Sink: ContextProxy.initializeState.
Expected: detect unrelated fallback and an invalid legacy load treated as absent.
Failure: an invalid current record activates legacy credentials.
Failure: bootstrap combines a legacy endpoint with a native secret.
Failure: a schema-invalid legacy record appears absent.
Cost: finite source/status model, loader regressions and review reruns.
Findings: base 288 states. Fallback, ignored selection, invalid-as-missing and mixed faults fail at 129, 106, 97 and 102 states. Reset reload fails at 194 states.
Review #3091: added source separation and typed legacy-outcome checks.
Review ratchet: covered 0, added 4, gap 0. Schema parsing is an oracle.
Claude #3091 added reset recovery after deleting the canonical record.
Cost: extended the source/status model and replayed reset on two legacy names.
This model checks a contract. It does not prove the implementation.
***************************************************************************)
CONSTANT Fault
VARIABLES current, selected, saved, native, legacy, loaded, phase
vars == <<current, selected, saved, native, legacy, loaded, phase>>
Init == /\ current \in {"absent", "invalid", "valid"}
        /\ selected \in {"a", "b"} /\ saved \in {"a", "b"} /\ native \in {"a", "b"}
        /\ legacy \in {"valid", "missing", "invalid", "unreadable"}
        /\ loaded = <<"none", "none">> /\ phase = "ready"
SelectedSource == IF Fault = "ignoreSelected" THEN saved ELSE selected
Load == /\ phase = "ready" /\ phase' = "loaded"
        /\ loaded' = IF current = "valid" THEN <<"current", "current">>
                      ELSE IF current = "invalid" /\ Fault # "fallback" THEN <<"blocked", "blocked">>
                      ELSE IF legacy = "valid" THEN <<SelectedSource, IF Fault = "mix" THEN native ELSE SelectedSource>>
                      ELSE IF Fault = "invalidAsMissing" /\ legacy = "invalid" THEN <<"missing", "missing">>
                      ELSE <<legacy, legacy>>
        /\ UNCHANGED <<current, selected, saved, native, legacy>>
Reset == /\ phase = "loaded" /\ phase' = "reset"
         /\ loaded' = IF Fault = "reloadReset" /\ legacy = "valid" THEN <<selected, selected>> ELSE <<"none", "none">>
         /\ UNCHANGED <<current, selected, saved, native, legacy>>
Next == Load \/ Reset
NoResetRecovery == phase # "reset" \/ loaded = <<"none", "none">>
NoFallback == current # "invalid" \/ loaded \in {<<"none", "none">>, <<"blocked", "blocked">>}
OneSource == current # "absent" \/ legacy # "valid" \/ loaded \in {<<"none", "none">>, <<selected, selected>>}
LegacyFailureIsReported == phase # "loaded" \/ current # "absent" \/ legacy \in {"valid", "missing"}
                            \/ loaded[1] \in {"invalid", "unreadable"}
Spec == Init /\ [][Next]_vars
=============================================================================
