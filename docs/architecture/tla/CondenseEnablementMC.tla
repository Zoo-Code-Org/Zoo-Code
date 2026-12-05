---- MODULE CondenseEnablementMC ----
\* Model-checking settings for CondenseEnablement. Carries the sabotage
\* gates that the variant cfgs override onto the declared constants.
EXTENDS CondenseEnablement

\* The sabotage reader: it passes without reading the setting. This is the
\* hardcoded-true recovery reader that issue 2321 reports.
UnguardedGate(enabled) == TRUE

\* The count-gated fallback reader: it truncates only when the counted
\* tokens exceed allowedTokens. This is the recovery code before the
\* PR 2860 review fix.
CountOnlyGate(countedOver) == countedOver

====
