---- MODULE WorkspaceToolPolicyMC ----
EXTENDS WorkspaceToolPolicy
UseSourcePolicy(allowed) == allowed
NoMoveEditor == FALSE
SkipSourceCheck(allowed) == TRUE
OpenLiveEditor == TRUE
RefuseSameFile(same) == ~same
TrustDestination(same) == TRUE
====
