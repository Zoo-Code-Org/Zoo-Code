---- MODULE CondenseEnablementMC ----
\* Model-checking settings for CondenseEnablement. Carries the sabotage
\* gate that the variant cfgs override onto the declared constants.
EXTENDS CondenseEnablement

\* The sabotage reader: it passes without reading the setting. This is the
\* hardcoded-true recovery reader that issue 2321 reports.
UnguardedGate(enabled) == TRUE

====
