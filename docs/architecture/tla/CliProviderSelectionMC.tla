---- MODULE CliProviderSelectionMC ----
\* Model-checking settings for CliProviderSelection.
EXTENDS CliProviderSelection

\* Sabotage: the forced openrouter fallback of the unfixed resolveProvider.
ForcedDefault(c) == IF c = "none" THEN "openrouter" ELSE c

====
