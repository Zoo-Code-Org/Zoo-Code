---- MODULE ApplyPatchMoveApprovalMC ----
EXTENDS ApplyPatchMoveApproval
AlwaysPermit(eligible) == TRUE
EditSource == TRUE
HideEarlierChanges == "omittedChanges"
IgnoreRemovalFailure == "ignoredRemovalFailure"
====
