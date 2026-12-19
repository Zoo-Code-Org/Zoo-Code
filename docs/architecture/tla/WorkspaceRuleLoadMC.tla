---- MODULE WorkspaceRuleLoadMC ----
\* Fault overrides for WorkspaceRuleLoad. Normal runs use the base operators.
EXTENDS WorkspaceRuleLoad

FirstReadFinished == 1 \in completed
IgnoreCancellation == ready
====
