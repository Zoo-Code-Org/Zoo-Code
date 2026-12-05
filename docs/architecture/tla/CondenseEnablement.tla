---- MODULE CondenseEnablement ----
\* Models the auto-condense enablement setting and the triggers that consult
\* it in src/core/task/Task.ts.
\* Source: the automatic trigger (attemptApiRequestWithActiveApi) reads
\* state.autoCondenseContext before it calls manageContext. The emergency
\* recovery (handleContextWindowExceededError) also reaches manageContext
\* when the provider rejects a request for context length.
\* Sink: summarizeConversation (src/core/condense/index.ts) replaces the
\* visible history with a summary.
\* Failure (issue 2321): a checkpoint restore brings back the full,
\* uncompacted history. The next request can then exceed the provider
\* limit, and the emergency recovery condenses the context although the
\* user set auto-condense off. A reader that ignores the setting on the
\* recovery trigger defeats the disable.
\* Invariant NoCondenseWhenDisabled: no reachable trace condenses the
\* context while the setting reads disabled.
\* Sabotage: each variant cfg replaces one declared gate. NoRecoveryGuard
\* models the unfixed recovery reader. NoAutoGuard drops the automatic
\* trigger's gate.
\* Expected before the run: the base cfg holds. Each sabotage cfg violates
\* NoCondenseWhenDisabled on a trace where the gate passes while the
\* setting reads false.
\* Cost: under 10 seconds; 2 distinct states in the base run.
\* Findings: none beyond the reported failure. Null result on the
\* automatic trigger: its reader honors the setting in this tree.
\* Ratchet: covered 0, added 1 (NoCondenseWhenDisabled), gap 0.
EXTENDS Naturals

CONSTANTS AutoGate(_), RecoveryGate(_)
    \* The gates a condense trigger consults. The fixed reader passes the
    \* setting through; a sabotage cfg overrides one gate.

VARIABLES
    \* The user's auto-condense setting.
    condenseEnabled,
    \* A condense ran while the setting read disabled.
    condensedWhileDisabled

vars == <<condenseEnabled, condensedWhileDisabled>>

\* The fixed reader: a trigger may condense only when the setting allows.
FixedGate(enabled) == enabled

Init == /\ condenseEnabled \in {TRUE, FALSE}
        /\ condensedWhileDisabled = FALSE

\* A condense runs. When the setting reads disabled, this records the
\* failure the invariant names.
CondenseHappens == /\ condensedWhileDisabled' = (condensedWhileDisabled \/ ~condenseEnabled)
                   /\ UNCHANGED condenseEnabled

\* The automatic trigger before each request.
AutoCondense == /\ AutoGate(condenseEnabled)
                /\ CondenseHappens

\* The emergency recovery after a context-window error.
RecoveryCondense == /\ RecoveryGate(condenseEnabled)
                    /\ CondenseHappens

\* The user flips the setting between requests.
SetSetting(newVal) == /\ condenseEnabled' = newVal
                      /\ UNCHANGED condensedWhileDisabled

Next == \/ SetSetting(TRUE)
        \/ SetSetting(FALSE)
        \/ AutoCondense
        \/ RecoveryCondense

Spec == Init /\ [][Next]_vars

TypeOK == /\ condenseEnabled \in BOOLEAN
          /\ condensedWhileDisabled \in BOOLEAN

\* The opposite of the failure: no trace condenses while the user has
\* auto-condense disabled.
NoCondenseWhenDisabled == ~condensedWhileDisabled

====
