---- MODULE EvalScriptPath ----
\* Source: runSummary file URL. Sink: Node script argument.
\* Failure: URL encoding changes the filesystem path sent to Node.
\* Invariant: ScriptPathPreserved requires the original path.
\* Scope: encoding and decoding are bounded oracles, not a copy of Node URL parsing.
\* Expect: pathname fails for encoded characters; fileURLToPath preserves the path.
\* Stance: the review finding preceded this invariant.
\* Review: 0 covered, 1 added, 0 gap. PR 2781 discussion_r4734380488.
\* Result: base passes in 3 states. NoDecode violates ScriptPathPreserved.
\* Replay: pathname fails the real path-domain test. fileURLToPath passes all four paths.
\* Property: workflow tests launch scripts from plain, space, percent, and Unicode paths.
\* Findings: no additional code bug or false alarm was found.
\* Prior gate: 424 evaluation tests, 33 workflow tests, both type checks, and applicable lint passed.
\* Prior cost: about 10 agent minutes, shared with the workflow and host review changes.
\* Change: consolidate header evidence. Expect no model or code behavior change.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalScriptPath.
\* This model does not prove Node or the implementation correct.
\* Result: base still passes in 3 states. NoDecode still fails. No behavior changed.
\* Gate: 426 evaluation tests, 33 workflow tests, both type checks, and applicable lint pass.
\* Cost: about 9 additional agent minutes shared across this simplification.
EXTENDS Naturals
CONSTANTS Paths, Decode
VARIABLE input
vars == <<input>>
Init == input \in Paths
Spec == Init /\ [][UNCHANGED input]_vars
Argument == IF Decode THEN input.original ELSE input.encoded
ScriptPathPreserved == Argument = input.original
====
