---- MODULE PreviewObservationRestoreMC ----
\* Model-checking settings for PreviewObservationRestore. One operator per non-default Mode.
EXTENDS PreviewObservationRestore
NoRestoreMode == "NoRestore"
NoWithdrawMode == "NoWithdraw"
ParentMode == "Parent"
WithdrawByValueMode == "WithdrawByValue"
NoForgetMode == "NoForget"
====
