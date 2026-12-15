---- MODULE EvalBaselinesMC ----
EXTENDS EvalBaselines
Enabled == TRUE
Disabled == FALSE
MCInputs == [integrity : BOOLEAN, approved : BOOLEAN,
             provenance : BOOLEAN, releaseMatches : BOOLEAN, freshIdentity : BOOLEAN, uploadOK : BOOLEAN, digestMatches : BOOLEAN, pointerMatches : BOOLEAN, handoffAuthorized : BOOLEAN,
             kind : {"product", "other"}, measurementCompatible : BOOLEAN, measurementInputsMatch : BOOLEAN, indexWriteOK : BOOLEAN]
====
