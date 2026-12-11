---- MODULE EvalHostPreparationMC ----
\* One prepared tree has three required build outputs.
EXTENDS EvalHostPreparation
Enabled == TRUE
Disabled == FALSE
MCOutputs == [extension : BOOLEAN, webviewScript : BOOLEAN, webviewStyles : BOOLEAN]
====
