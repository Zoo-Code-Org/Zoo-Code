---- MODULE PatchDeleteApproval ----
\* Source: ApplyPatchTool.handleDeleteFile supplies a requested path and a resolved entry.
\* Sink: checkAutoApproval chooses a prompt or automatic deletion.
\* Failure: an excluded requested path or protected resolved path is deleted without a prompt.
\* Invariants: NoUnapprovedDelete and NoFalsePrompt for the modeled allowlist decision.
\* Oracle: reqAllowed, targetAllowed, lexicalProtected, physicalProtected, linkedRoot.
\* Review #3046: 3 added (two High, one Medium); 1 gap (Task.ask integration coverage).
\* Review 2: 1 added (model precedence); 4 gaps in code/tests now have real tests.
\* Expected: base passes; NoRequested, NoPhysical, and NoRootEquivalence fail.
\* Result: base 64 states passes; NoRequested, NoPhysical, NoRootEquivalence fail at 41, 59, 58.
\* Replay: three real deletion tests failed on the original PR head and pass after the fix.
\* Cost: TLC takes under 3 seconds for four configs. Agent time is not measured.
\* Limit: path matching and filesystem changes are oracles. Tests check actual paths.
\* Source: Git pattern order and negation: https://git-scm.com/docs/gitignore

EXTENDS TLC

CONSTANTS CheckRequested, CheckPhysical, RootEquivalence
VARIABLES phase, reqAllowed, targetAllowed, lexicalProtected, physicalProtected, linkedRoot, approved

vars == <<phase, reqAllowed, targetAllowed, lexicalProtected, physicalProtected, linkedRoot, approved>>

Init ==
    /\ phase = "select"
    /\ reqAllowed \in BOOLEAN
    /\ targetAllowed \in BOOLEAN
    /\ lexicalProtected \in BOOLEAN
    /\ physicalProtected \in BOOLEAN
    /\ linkedRoot \in BOOLEAN
    /\ approved = FALSE

EffectiveTargetAllowed == targetAllowed /\ (RootEquivalence \/ ~linkedRoot)

Decide ==
    /\ phase = "select"
    /\ phase' = "done"
    /\ approved' = (EffectiveTargetAllowed
                     /\ (~CheckRequested \/ reqAllowed)
                     /\ ~lexicalProtected
                     /\ (~CheckPhysical \/ ~physicalProtected))
    /\ UNCHANGED <<reqAllowed, targetAllowed, lexicalProtected, physicalProtected, linkedRoot>>

Next == Decide
Spec == Init /\ [][Next]_vars

ExpectedApproval == reqAllowed /\ targetAllowed /\ ~lexicalProtected /\ ~physicalProtected
NoUnapprovedDelete == phase # "done" \/ ~approved \/ ExpectedApproval
NoFalsePrompt == phase # "done" \/ ~ExpectedApproval \/ approved

====
