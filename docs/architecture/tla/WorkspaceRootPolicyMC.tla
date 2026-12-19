---- MODULE WorkspaceRootPolicyMC ----
EXTENDS WorkspaceRootPolicy
UsePrimaryOnly(root) == root = "primary"
ProtectPrimaryOnly(root) == root = "primary"
====
