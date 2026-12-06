---- MODULE CondenseEnablement ----
\* Models the auto-condense enablement setting and the triggers that consult
\* it in src/core/task/Task.ts.
\* Source: the automatic trigger (attemptApiRequestWithActiveApi) reads
\* state.autoCondenseContext before it calls manageContext. The emergency
\* recovery (handleContextWindowExceededError) also reaches manageContext
\* when the provider rejects a request for context length.
\* Sink: summarizeConversation (src/core/condense/index.ts) replaces the
\* visible history with a summary. truncateConversation
\* (src/core/context-management/index.ts) hides the older half of it.
\* Failure 1 (issue 2321): a checkpoint restore brings back the full,
\* uncompacted history. The next request can then exceed the provider
\* limit, and the emergency recovery condenses the context although the
\* user set auto-condense off. A reader that ignores the setting on the
\* recovery trigger defeats the disable.
\* Invariant NoCondenseWhenDisabled: no reachable trace condenses the
\* context while the setting reads disabled.
\* Failure 2 (PR 2860 review thread 4807990001): with the setting off, the
\* recovery truncates only when the counted tokens exceed allowedTokens.
\* The count is the previous usage plus an estimate. After a provider
\* rejection it can sit below that line. The history then stays unchanged
\* and the retry resends the rejected prompt until the retry cap.
\* Invariant RecoveryAlwaysReduces: no reachable trace ends a recovery
\* with the history unchanged.
\* Sabotage: each variant cfg replaces one declared gate. NoRecoveryGuard
\* models the unfixed recovery condense reader (issue 2321). NoAutoGuard
\* drops the automatic trigger's gate. CountOnlyFallback keeps the count
\* gate on the recovery truncation (the code before the PR 2860 fix).
\* Scope: the history holds a truncatable pair. truncateConversation
\* removes nothing from a shorter history; that case is out of scope.
\* The automatic trigger reads the count line only (no rejection yet) and
\* is not part of either failure.
\* Expected before the run: the base cfg holds. NoAutoGuard and
\* NoRecoveryGuard violate NoCondenseWhenDisabled. CountOnlyFallback
\* violates RecoveryAlwaysReduces on a trace where the count sits below
\* the line.
\* Cost: under 10 seconds; 4 distinct states in the base run (the two
\* failure flags never flip there, so 2 x 2 inputs remain).
\* Findings: none beyond the reported failures. Null result on the
\* automatic trigger: its reader honors the setting in this tree.
\* Ratchet: covered 0, added 2 (NoCondenseWhenDisabled;
\* RecoveryAlwaysReduces), gap 0.
EXTENDS Naturals

CONSTANTS AutoGate(_), RecoveryGate(_), FallbackGate(_)
    \* The gates a trigger consults. The fixed readers pass the setting and
    \* the rejection through; a sabotage cfg overrides one gate.

VARIABLES
    \* The user's auto-condense setting.
    condenseEnabled,
    \* A condense ran while the setting read disabled.
    condensedWhileDisabled,
    \* The counted tokens exceed allowedTokens (the local estimate).
    countedOverAllowed,
    \* A recovery ended with the history unchanged.
    recoveryUnreduced

vars == <<condenseEnabled, condensedWhileDisabled, countedOverAllowed, recoveryUnreduced>>

\* The fixed reader: a trigger may condense only when the setting allows.
FixedGate(enabled) == enabled

\* The fixed recovery truncation ignores the count: the provider already
\* rejected the request, so the count is no evidence that the prompt fits.
FixedFallbackGate(countedOver) == TRUE

Init == /\ condenseEnabled \in {TRUE, FALSE}
        /\ condensedWhileDisabled = FALSE
        /\ countedOverAllowed \in BOOLEAN
        /\ recoveryUnreduced = FALSE

\* A condense runs. When the setting reads disabled, this records the
\* failure the invariant names.
CondenseHappens == /\ condensedWhileDisabled' = (condensedWhileDisabled \/ ~condenseEnabled)
                   /\ UNCHANGED <<condenseEnabled, countedOverAllowed, recoveryUnreduced>>

\* The automatic trigger before each request.
AutoCondense == /\ AutoGate(condenseEnabled)
                /\ CondenseHappens

\* The emergency recovery after a context-window error: the setting
\* allows a condense.
RecoveryCondense == /\ RecoveryGate(condenseEnabled)
                    /\ CondenseHappens

\* The emergency recovery: the setting is off and the fallback truncation
\* hides the older half of the history. A reduction changes no modelled
\* variable; the action stays so the branch is visible in a trace.
RecoveryTruncate == /\ ~RecoveryGate(condenseEnabled)
                    /\ FallbackGate(countedOverAllowed)
                    /\ UNCHANGED vars

\* The emergency recovery: the setting is off and the fallback gate
\* blocks the truncation. The history stays unchanged (failure 2).
RecoveryNoop == /\ ~RecoveryGate(condenseEnabled)
                /\ ~FallbackGate(countedOverAllowed)
                /\ recoveryUnreduced' = TRUE
                /\ UNCHANGED <<condenseEnabled, condensedWhileDisabled, countedOverAllowed>>

\* The user flips the setting between requests.
SetSetting(newVal) == /\ condenseEnabled' = newVal
                      /\ UNCHANGED <<condensedWhileDisabled, countedOverAllowed, recoveryUnreduced>>

\* A new request brings a new token count.
SetCount(newVal) == /\ countedOverAllowed' = newVal
                    /\ UNCHANGED <<condenseEnabled, condensedWhileDisabled, recoveryUnreduced>>

Next == \/ SetSetting(TRUE)
        \/ SetSetting(FALSE)
        \/ SetCount(TRUE)
        \/ SetCount(FALSE)
        \/ AutoCondense
        \/ RecoveryCondense
        \/ RecoveryTruncate
        \/ RecoveryNoop

Spec == Init /\ [][Next]_vars

TypeOK == /\ condenseEnabled \in BOOLEAN
          /\ condensedWhileDisabled \in BOOLEAN
          /\ countedOverAllowed \in BOOLEAN
          /\ recoveryUnreduced \in BOOLEAN

\* The opposite of failure 1: no trace condenses while the user has
\* auto-condense disabled.
NoCondenseWhenDisabled == ~condensedWhileDisabled

\* The opposite of failure 2: every recovery reduces the history.
RecoveryAlwaysReduces == ~recoveryUnreduced

====
