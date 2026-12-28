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
\* Simplification: Prepare and Observe were one ordered pair over an oracle path. FaultReached is now a named constant ASSUME.
\* Expect: fixed passes in 0 states. MissedFaultHook fails on FaultReached.
\* Result: fixed passes in 0 states. MissedFaultHook fails on FaultReached. Cost: one agent. No new defect found.
CONSTANT CanonicalFixtures
WriterTarget == "canonical"
HookTarget(fixturePath) == IF CanonicalFixtures THEN WriterTarget ELSE fixturePath
ASSUME FaultReached == \A fixturePath \in {"canonical", "alias"} : HookTarget(fixturePath) = WriterTarget
====
