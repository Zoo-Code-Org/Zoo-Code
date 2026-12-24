---- MODULE StagingIdentityBindingMC ----
\* Model-checking settings for StagingIdentityBinding. One operator per non-default Mode.
EXTENDS StagingIdentityBinding
AdoptedMode == "Adopted"
NoRetryMode == "NoRetry"
RecordedAfterWriteMode == "RecordedAfterWrite"
SplitCommitMode == "SplitCommit"
====
