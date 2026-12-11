---- MODULE CondenseEnablementMC ----
\* Model-checking settings for CondenseEnablement. Carries the sabotage
\* gates that the variant cfgs override onto the declared constants.
EXTENDS CondenseEnablement

\* The sabotage reader: it passes without reading the setting. This is the
\* hardcoded-true recovery reader that issue 2321 reports.
UnguardedGate(enabled) == TRUE

\* The count-gated fallback reader: it truncates only when the counted
\* tokens exceed allowedTokens, on both settings. This is the recovery
\* code before the PR 2860 review fix.
CountOnlyGate(countedOver, settingEnabled) == countedOver

\* The enabled-path count-gated fallback: the disabled path keeps its
\* unconditional fallback, but the enabled recovery truncates only when
\* the count exceeds the line. This is the blind spot that PR 2860 review
\* thread 4810146238 reports: with the setting on, a skipped or failed
\* summary leaves the count-gated fallback as the only reduction.
EnabledCountOnlyGate(countedOver, settingEnabled) ==
    IF settingEnabled THEN countedOver ELSE TRUE

====
