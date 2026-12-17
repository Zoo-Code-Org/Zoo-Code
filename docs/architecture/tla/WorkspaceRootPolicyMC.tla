---- MODULE WorkspaceRootPolicyMC ----
\* Fault overrides for WorkspaceRootPolicy. Normal runs use the base operators.
EXTENDS WorkspaceRootPolicy

UsePrimary(root) == "primary"
ProtectPrimaryOnly(root) == root = "primary"
====
