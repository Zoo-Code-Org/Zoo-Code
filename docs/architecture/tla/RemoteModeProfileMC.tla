---- MODULE RemoteModeProfileMC ----
\* Model-checking settings for RemoteModeProfile. check.sh runs every config against this module.
EXTENDS RemoteModeProfile

\* Sabotage: a check that never keeps the current profile.
Never(p) == FALSE
====
