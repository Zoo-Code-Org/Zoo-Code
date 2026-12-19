\* Models isPathOutsideWorkspace, RooProtectedController.isWriteProtected, and checkAutoApproval.
\* Expect ordinary files in an open root to use normal approval settings.
\* Expect protected and outside files to require separate approval.
\* Cost: three open roots and one write. Path resolution is an input.
\* TLC passed 33 states. Primary and protected controls violated
\* OrdinaryWorkspaceWritesAllowed and ProtectedWritesNeedApproval, respectively.
\* The link control violated OutsideWritesNeedApproval.
\* PR #2753 review of edea8bc6c: added 1 for an external link target.
\* Covered 0. Gap 2: rule I/O and prompt cancellation are tested at their own boundaries.
\* Index writes and command execution are outside this model.
---- MODULE WorkspaceRootPolicy ----
VARIABLES named, target, protected, ask
vars == <<named, target, protected, ask>>

Roots == {"parent", "nested", "third"}
Targets == Roots \cup {"outside"}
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

Next == \E requested \in Targets, resolved \in Targets, sensitive \in BOOLEAN :
    CheckWrite(requested, resolved, sensitive)
Spec == Init /\ [][Next]_vars

ProtectedWritesNeedApproval == (named \in Roots /\ target \in Roots /\ protected) => ask
OrdinaryWorkspaceWritesAllowed == (named \in Roots /\ target \in Roots /\ ~protected) => ~ask
OutsideWritesNeedApproval == (named = "outside" \/ target = "outside") => ask
====
