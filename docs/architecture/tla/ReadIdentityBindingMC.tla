---- MODULE ReadIdentityBindingMC ----
\* Model-checking settings for ReadIdentityBinding. One operator per non-default Mode.
EXTENDS ReadIdentityBinding
NoAgreementCheckMode == "NoAgreementCheck"
NoCloseOnStatFailureMode == "NoCloseOnStatFailure"
ParentMode == "Parent"
PathTokenMode == "PathToken"
====
