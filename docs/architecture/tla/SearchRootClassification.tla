---- MODULE SearchRootClassification ----
\* Source: workspace.workspaceFolders in resolveSearchTarget.
\* Sink: SearchFilesTool.execute sends isOutsideWorkspace for approval.
\* Failure: a virtual root grants inside approval or a missing root blocks outside approval.
\* Invariant: ClassificationMatchesPolicy requires a resolved file root for inside approval.
\* Expect: both fault settings fail; the safe settings pass without new findings.
\* Model: root resolution and containment are oracles, not filesystem implementations.
\* Review: 0 covered, 2 added, 0 gap from PR 3014 review.
\* Result: safe 4 distinct states pass; both fault settings fail at the initial state.
\* Replay: two public-tool tests failed on the original PR and pass after the fix.
\* Property: public tool tests cover virtual, missing, second-root, and parent paths.
\* Gate: 8 tool, 3 tool-ignore, 13 ripgrep, and 15 ignore tests pass.
\* Cost: about 15 agent minutes including model, replay, and local checks.
\* Findings: no new model defect; the two known bugs were confirmed.
\* Limit: this model does not prove Windows path spelling or ripgrep behavior.
EXTENDS Naturals, Sequences
CONSTANTS Cases, TrustVirtual, BlockOnMissing
VARIABLE input
vars == <<input>>

Init == input \in Cases
Spec == Init /\ [][UNCHANGED vars]_vars

RootGrants(root) == root.resolves /\ root.contains /\ (root.scheme = "file" \/ TrustVirtual)
AnyGrant == \E i \in 1..Len(input.roots): RootGrants(input.roots[i])
AnyMissing == \E i \in 1..Len(input.roots):
                input.roots[i].scheme = "file" /\ ~input.roots[i].resolves
Decision == IF AnyGrant THEN "inside"
            ELSE IF BlockOnMissing /\ AnyMissing THEN "blocked"
            ELSE "outside"
ClassificationMatchesPolicy == Decision = input.expected
====
