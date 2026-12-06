---- MODULE JsonFaultInjection ----
\* Source: writer and TaskHistoryStore test paths. Sink: rename, stat, and unlink fault hooks.
\* Failure: a lexical fixture path does not match the canonical writer path.
\* Expect: canonical fixtures reach the hook; the alias variant fails.
\* Property tests: safeWriteJson.test.ts and safeWriteJson.interruption.test.ts in utils/__tests__.
\* Replay: an aliased TMPDIR reproduced all 15 Windows assertion failures on Linux.
\* After the fix, both suites pass all 53 cases with an aliased TMPDIR and the CI config.
\* CI ratchet: added 1, covered 0, gap 0. CI logs came before this invariant.
\* Cost: one agent, two fixture roots. Result: fixed passes in 6 states; the alias variant fails. No new defect found.
\* This checks path-spelling assumptions, not native path resolution or production code.
\* PR #2762 follow-up: covered 2, added 0, gap 0. The same alias mismatch bypassed unlink hooks.
\* Property test: core/task-persistence/__tests__/TaskHistoryStore.deleteSemantics.spec.ts.
\* Expect: resolving the fixture root restores all three missing unlink failures.
\* Replay before fix: an aliased TMPDIR reproduces all three Windows failures on Linux.
\* Wider alias replay: a read barrier also paused the delete helper at a different path spelling.
\* Property test: core/task-persistence/__tests__/TaskHistoryStore.realConcurrency.spec.ts.
\* Follow-up result: 240 tests pass with an aliased TMPDIR. No new production defect found.
\* Cost: one agent, two fixture roots; no model state was added.
\* Windows CI passes the writer suites; the TaskHistoryStore fixture fix awaits native CI.
EXTENDS Naturals
CONSTANT CanonicalFixtures
VARIABLES fixturePath, phase, hookObserved
vars == <<fixturePath, phase, hookObserved>>
WriterTarget == "canonical"
HookTarget == IF CanonicalFixtures THEN WriterTarget ELSE fixturePath
Init == fixturePath \in {"canonical", "alias"} /\ phase = "setup" /\ hookObserved = FALSE
Prepare == phase = "setup" /\ phase' = "ready" /\ UNCHANGED <<fixturePath, hookObserved>>
Observe == phase = "ready" /\ phase' = "observed"
    /\ hookObserved' = (HookTarget = WriterTarget) /\ UNCHANGED fixturePath
Next == Prepare \/ Observe
Spec == Init /\ [][Next]_vars
FaultReached == phase = "observed" => hookObserved
====
