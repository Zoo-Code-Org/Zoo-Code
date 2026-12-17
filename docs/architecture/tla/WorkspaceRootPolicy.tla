\* Models RooProtectedController and ExecuteCommandTool root selection.
\* Expect protected writes and relative command arguments to use the target root.
\* Cost: two roots and two policy operations. Preparation time was not measured.
\* TLC found five states. Both primary-only configs violated their invariants.
\* PR #2753: model covers protected patterns and command working directory.
\* Added 0. Covered 0. Gap 1 for cost reporting, which is outside the state model.
\* File naming, prompt paths, and command parsing are covered in unit tests.
---- MODULE WorkspaceRootPolicy ----
CONSTANT PrimaryOnly
VARIABLES target, workingRoot, kind, denied
vars == <<target, workingRoot, kind, denied>>

Roots == {"primary", "secondary"}
Init ==
    /\ target = "none"
    /\ workingRoot = "primary"
    /\ kind = "none"
    /\ denied = FALSE

CheckWrite(root) ==
    /\ kind = "none"
    /\ kind' = "protectedWrite"
    /\ target' = root
    /\ denied' = (root = "primary" \/ ~PrimaryOnly)
    /\ UNCHANGED workingRoot

CheckCommand(root) ==
    /\ kind = "none"
    /\ kind' = "relativeRead"
    /\ workingRoot' = root
    /\ target' = IF PrimaryOnly THEN "primary" ELSE root
    /\ denied' = (target' = "secondary")

Next == \E root \in Roots : CheckWrite(root) \/ CheckCommand(root)
Spec == Init /\ [][Next]_vars

ProtectedWritesNeedApproval == kind = "protectedWrite" => denied
CommandUsesSelectedRoot ==
    kind = "relativeRead" => (target = workingRoot /\ denied = (workingRoot = "secondary"))
====
