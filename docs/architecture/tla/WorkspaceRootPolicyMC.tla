---- MODULE WorkspaceRootPolicyMC ----
EXTENDS WorkspaceRootPolicy
UsePrimaryOnly(root) == root = "parent"
ProtectPrimaryOnly(root) == root = "parent"
TrustNamedPath(requested, resolved) == ~IsInWorkspace(requested)
TrustFoldedRoot(requested, resolved) ==
    ~(IsInWorkspace(requested) \/ requested = "differentRootCase") \/ ~IsInWorkspace(resolved)
TrustVolumeAlias(resolved) == resolved /= "unresolved"
TrustCaseAlias(resolved) == resolved \in {"volume", "caseDirect", "caseAlias"}
====
