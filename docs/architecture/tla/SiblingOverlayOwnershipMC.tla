---- MODULE SiblingOverlayOwnershipMC ----
\* Model-checking settings for SiblingOverlayOwnership.
EXTENDS SiblingOverlayOwnership
AbsentAlwaysMode == "AbsentAlways"
DeletingMode == TRUE
NoOwnCheckMode == "NoOwnCheck"
NoPinCheckMode == "NoPinCheck"
NoQueueMode == "NoQueue"
RestoreWithoutBumpMode == FALSE
TrustVerifyMode == "TrustVerify"
ValueVerifyMode == "ValueVerify"
====
