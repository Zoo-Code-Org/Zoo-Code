---- MODULE WorkspaceToolPolicyMC ----
EXTENDS WorkspaceToolPolicy
UseTaskPolicy(taskPolicy, actualPolicy) == taskPolicy
SkipSourceCheck(allowed) == TRUE
OpenLiveEditor == TRUE
====
