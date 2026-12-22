\* Models isPathOutsideWorkspace, RooProtectedController.isWriteProtected, and checkAutoApproval.
\* Expect ordinary files in an open root to use normal approval settings.
\* Expect protected and outside files to require separate approval.
\* A whole-volume file grant needs a direct destination.
\* Cost: one file operation, with three project roots or a whole volume.
\* Path resolution and pattern matching are inputs.
\* TLC passed 46 states. All six fault controls broke their invariants.
\* PR #2753 review on fd84fbcdc: outside approval covers different root case.
\* PR #2753, discussions 4994429224 and 4995159004: added 2 for volume aliases and case.
\* Covered 1 for the earlier external link. Gap 2 for rule I/O and prompt cancellation.
\* Index writes and command execution are outside this model.
---- MODULE WorkspaceRootPolicy ----
VARIABLES named, target, protected, ask
vars == <<named, target, protected, ask>>

Roots == {"parent", "nested", "third"}
Targets == Roots \cup {"outside"}
RequestedNames == Targets \cup {"differentRootCase"}
Init == /\ named = "none" /\ target = "none" /\ protected = FALSE /\ ask = FALSE

IsInWorkspace(root) == root \in Roots
IsProtected(root) == root \in Roots

NeedsOutsideApproval(requested, resolved) ==
    ~IsInWorkspace(requested) \/ ~IsInWorkspace(resolved)

CheckWrite(requested, resolved, sensitive) ==
    /\ target = "none"
    /\ named' = requested
    /\ target' = resolved
    /\ protected' = sensitive
    /\ ask' = (NeedsOutsideApproval(requested, resolved) \/ (sensitive /\ IsProtected(resolved)))

VolumeGrantUsesDirectFile(resolved) == resolved \in {"volume", "caseDirect"}

CheckVolumeGrant(resolved) ==
    /\ target = "none"
    /\ named' = "volume"
    /\ target' = resolved
    /\ protected' = FALSE
    /\ ask' = ~VolumeGrantUsesDirectFile(resolved)

Next ==
    \/ \E requested \in RequestedNames, resolved \in Targets, sensitive \in BOOLEAN :
        CheckWrite(requested, resolved, sensitive)
    \/ \E resolved \in {"volume", "redirected", "unresolved", "caseDirect", "caseAlias"} :
        CheckVolumeGrant(resolved)
Spec == Init /\ [][Next]_vars

ProtectedWritesNeedApproval == (named \in Roots /\ target \in Roots /\ protected) => ask
OrdinaryWorkspaceWritesAllowed == (named \in Roots /\ target \in Roots /\ ~protected) => ~ask
OutsideWritesNeedApproval == (named \in {"outside", "differentRootCase"} \/ target = "outside") => ask
VolumeGrantNeedsDirectFile == named = "volume" => (ask = (target \notin {"volume", "caseDirect"}))
====
