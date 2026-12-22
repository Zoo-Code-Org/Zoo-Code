---- MODULE ApplyPatchMoveApprovalMC ----
EXTENDS ApplyPatchMoveApproval
AlwaysPermit(eligible) == TRUE
EditSource == TRUE
IgnoreRemovalFailure == "ignoredRemovalFailure"
====
