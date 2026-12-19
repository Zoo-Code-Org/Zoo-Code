\* Models direct writes under RooProtectedController and workspace approval.
\* Expect ordinary files in an open root to use normal approval settings.
\* Expect protected and outside files to require separate approval.
\* Cost: two open roots, one outside path, and one requested write.
\* Index writes and command execution are outside this model.
---- MODULE WorkspaceRootPolicy ----
VARIABLES target, protected, ask
vars == <<target, protected, ask>>

Roots == {"primary", "secondary"}
Targets == Roots \cup {"outside"}
Init == /\ target = "none" /\ protected = FALSE /\ ask = FALSE

IsInWorkspace(root) == root \in Roots
IsProtected(root) == root \in Roots

CheckWrite(root, sensitive) ==
    /\ target = "none"
    /\ target' = root
    /\ protected' = sensitive
    /\ ask' = (~IsInWorkspace(root) \/ (sensitive /\ IsProtected(root)))

Next == \E root \in Targets, sensitive \in BOOLEAN : CheckWrite(root, sensitive)
Spec == Init /\ [][Next]_vars

ProtectedWritesNeedApproval == (target \in Roots /\ protected) => ask
OrdinaryWorkspaceWritesAllowed == (target \in Roots /\ ~protected) => ~ask
OutsideWritesNeedApproval == (target = "outside") => ask
====
