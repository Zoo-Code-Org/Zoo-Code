---- MODULE WorkspaceToolPolicyMC ----
EXTENDS WorkspaceToolPolicy
UseSourcePolicy(allowed) == allowed
NoMoveEditor == FALSE
SkipSourceCheck(allowed) == TRUE
OpenLiveEditor == TRUE
RefuseSameFile(same, inside) == ~same /\ inside
TrustDestination(same, inside) == inside
TrustBroaderRoot(same, inside) == ~same
ReportDeletion(deleted) == IF deleted THEN "moved" ELSE "partial"
IgnoreDeletion(deleted) == "moved"
CheckBoundary(ok) == ok
SkipBoundary(ok) == TRUE
====
