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
\* Failure 2 (PR 2860 review thread 4807990001): with the setting off, the
\* recovery truncates only when the counted tokens exceed allowedTokens.
\* The count is the previous usage plus an estimate. After a provider
\* rejection it can sit below that line. The history then stays unchanged
\* and the retry resends the rejected prompt until the retry cap.
\* Failure 3 (PR 2860 review thread 4810146238): the enabled recovery path
\* can also end unchanged. With the setting on, the summary is skipped
\* below the forced threshold or fails, and only the fallback reduces.
\* A model without that branch cannot see a missed fallback there.
\* Invariant NoCondenseWhenDisabled: no reachable trace condenses the
\* context while the setting reads disabled.
\* Invariant RecoveryAlwaysReduces: no reachable trace ends a recovery
\* with the history unchanged, on both settings.
\* Sabotage: each variant cfg replaces one declared gate. NoRecoveryGuard
\* models the unfixed recovery condense reader (issue 2321). NoAutoGuard
\* drops the automatic trigger's gate. CountOnlyFallback keeps the count
\* gate on the recovery fallback, both settings (the code before the PR
\* 2860 fix). EnabledCountOnlyFallback gates only the enabled path's
\* fallback on the count; RecoveryAlwaysReduces must fail on an enabled
\* trace there (thread 4810146238).
\* Oracle: summarySucceeded folds the two enabled-path outcomes that take
\* the fallback, "skipped below the forced threshold" and "summary
\* failed", into one input. The environment picks it; the model never
\* computes it. A successful summary stays a successful recovery.
\* Scope: the history holds a truncatable pair. truncateConversation
\* removes nothing from a shorter history; that case is out of scope.
\* The automatic trigger reads the count line only (no rejection yet) and
\* is not part of any failure.
\* Expected before the run: the base cfg holds. NoAutoGuard and
\* NoRecoveryGuard violate NoCondenseWhenDisabled. CountOnlyFallback
\* violates RecoveryAlwaysReduces on a trace where the count sits below
\* the line. EnabledCountOnlyFallback violates RecoveryAlwaysReduces on
\* a trace with the setting on, the summary not taken, and the count
\* below the line.
\* Cost: under 10 seconds; 8 distinct states in the base run (2 settings
\* x 2 counts x 2 summary outcomes; the failure flags never flip there).
\* Findings: none beyond the reported failures. Null result on the
\* automatic trigger: its reader honors the setting in this tree.
\* Ratchet: covered 0, added 3 (NoCondenseWhenDisabled;
\* RecoveryAlwaysReduces; summary-outcome oracle and the enabled-path
\* fallback, PR 2860 thread 4810146238), gap 0.
EXTENDS Naturals

CONSTANTS AutoGate(_), RecoveryGate(_), FallbackGate(_, _)
    \* The gates a trigger consults. The fixed readers pass the setting and
    \* the rejection through; a sabotage cfg overrides one gate. FallbackGate
    \* reads the count and the setting, so a sabotage can gate one path.

VARIABLES
    \* The user's auto-condense setting.
    condenseEnabled,
    \* A condense ran while the setting read disabled.
    condensedWhileDisabled,
    \* The counted tokens exceed allowedTokens (the local estimate).
    countedOverAllowed,
    \* The enabled recovery's summary oracle: TRUE = a summary ran and
    \* succeeded. FALSE = skipped below the forced threshold or failed.
    summarySucceeded,
    \* A recovery ended with the history unchanged.
    recoveryUnreduced

vars == <<condenseEnabled, condensedWhileDisabled, countedOverAllowed, summarySucceeded, recoveryUnreduced>>

\* The fixed reader: a trigger may condense only when the setting allows.
FixedGate(enabled) == enabled

\* The fixed recovery truncation ignores the count on both settings: the
\* provider already rejected the request, so the count is no evidence
\* that the prompt fits.
FixedFallbackGate(countedOver, settingEnabled) == TRUE

Init == /\ condenseEnabled \in {TRUE, FALSE}
        /\ condensedWhileDisabled = FALSE
        /\ countedOverAllowed \in BOOLEAN
        /\ summarySucceeded \in BOOLEAN
        /\ recoveryUnreduced = FALSE

\* A condense runs. When the setting reads disabled, this records the
\* failure the invariant names.
CondenseHappens == /\ condensedWhileDisabled' = (condensedWhileDisabled \/ ~condenseEnabled)
                   /\ UNCHANGED <<condenseEnabled, countedOverAllowed, summarySucceeded, recoveryUnreduced>>

\* The automatic trigger before each request.
AutoCondense == /\ AutoGate(condenseEnabled)
                /\ CondenseHappens

\* The recovery takes the condense branch: the setting allows a condense
\* and the summary oracle reports a successful summary.
AttemptSummary == /\ RecoveryGate(condenseEnabled)
                  /\ summarySucceeded

\* The emergency recovery after a context-window error: a successful
\* summary replaces the history.
RecoveryCondense == /\ AttemptSummary
                    /\ CondenseHappens

\* The emergency recovery falls through to the fallback truncation: the
\* setting is off, or the summary was skipped or failed. The older half
\* of the history is hidden. A reduction changes no modelled variable;
\* the action stays so the branch is visible in a trace.
RecoveryTruncate == /\ ~AttemptSummary
                    /\ FallbackGate(countedOverAllowed, condenseEnabled)
                    /\ UNCHANGED vars

\* The fallback gate blocks the truncation. The history stays unchanged
\* (failure 2, failure 3). The fixed gate never blocks; the sabotage cfgs
\* make this state reachable.
RecoveryNoop == /\ ~AttemptSummary
                /\ ~FallbackGate(countedOverAllowed, condenseEnabled)
                /\ recoveryUnreduced' = TRUE
                /\ UNCHANGED <<condenseEnabled, condensedWhileDisabled, countedOverAllowed, summarySucceeded>>

\* The user flips the setting between requests.
SetSetting(newVal) == /\ condenseEnabled' = newVal
                      /\ UNCHANGED <<condensedWhileDisabled, countedOverAllowed, summarySucceeded, recoveryUnreduced>>

\* A new request brings a new token count.
SetCount(newVal) == /\ countedOverAllowed' = newVal
                    /\ UNCHANGED <<condenseEnabled, condensedWhileDisabled, summarySucceeded, recoveryUnreduced>>

\* The next summary attempt on the enabled path gets a new outcome.
SetSummaryOutcome(newVal) == /\ summarySucceeded' = newVal
                             /\ UNCHANGED <<condenseEnabled, condensedWhileDisabled, countedOverAllowed, recoveryUnreduced>>

Next == \/ SetSetting(TRUE)
        \/ SetSetting(FALSE)
        \/ SetCount(TRUE)
        \/ SetCount(FALSE)
        \/ SetSummaryOutcome(TRUE)
        \/ SetSummaryOutcome(FALSE)
        \/ AutoCondense
        \/ RecoveryCondense
        \/ RecoveryTruncate
        \/ RecoveryNoop

Spec == Init /\ [][Next]_vars

TypeOK == /\ condenseEnabled \in BOOLEAN
          /\ condensedWhileDisabled \in BOOLEAN
          /\ countedOverAllowed \in BOOLEAN
          /\ summarySucceeded \in BOOLEAN
          /\ recoveryUnreduced \in BOOLEAN

\* The opposite of failure 1: no trace condenses while the user has
\* auto-condense disabled.
NoCondenseWhenDisabled == ~condensedWhileDisabled

\* The opposite of failures 2 and 3: every recovery reduces the history,
\* on both settings.
RecoveryAlwaysReduces == ~recoveryUnreduced

====
