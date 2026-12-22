---- MODULE RunStateKernelMC ----
\* Model-checking settings for RunStateKernel. Source: Next. Sink: MCSpec and the TLC configs.
\* Failure: a model limit changes the shared transition rules. Keep limits here; the core has no finite cap.
\* Expected: 5160 states pass; 11 sabotage configs fail. Result: all match, with no new model bug.
\* Cost: about 20 seconds for all configs. PR 2244, discussion_r4633780176 is a file-layout gap.
\* Each override replaces one guard or effect. MCNext bounds successors; it does not add a production guard.
EXTENDS RunStateKernel

CONSTANTS MaxAsks, MaxGen
BoundedAskTimestamps == 1..MaxAsks

\* Reuse: an ask can carry the askTs of an earlier ask (issue 2365).
AskTsAny(t) == TRUE
\* ResumeResetsLatches: the first start clears the latches, as resumeAfterDelegation did before.
InitializedResetsLatches == abort' = FALSE /\ abandoned' = FALSE /\ disposed' = FALSE
StreamStartAnyPhase == TRUE
StreamEndResetsGen == 0
AskStartIgnoresAbort == phase = "running"
SettleAny(k) == TRUE
AcceptIgnoresTs(k) == phase = "running" /\ ~abort
AcceptKeepsAsk == ask
ReasonOverwrites == TRUE
AbandonAnyTime == TRUE
DisposeKeepsAbort == abort

\* Source: Task.requestAbort and Task.requestAbandon. Sink: Task.abandoned.
\* Failure: a cancelled task is treated as abandoned before the latch is set.
\* Expect the latch reader to pass and the abort reader to fail after requestAbort(false).
\* Result: 5160 states pass. The abort reader fails after 5 states. No new model bug.
\* Cost: under 1 minute for all configs. Code replay: Task.run-shadow.spec.ts.
AbandonedRead == abandoned
AbandonedReadMatchesLatch == AbandonedRead = abandoned
ReadAbortAsAbandoned == abort

\* Source: Task.markInitialized and Task.markCompletionAccepted. Sink: Task.isInitialized.
\* Failure: an initialization reader reports false after the task completes.
\* Expect the phase reader to pass and the running-only reader to fail on completion.
\* Result: 5160 states pass. The running-only reader fails after 36 states. No new model bug.
\* Cost: under 1 minute for all configs. Code replay: Task.run-shadow.spec.ts.
InitializedRead == phase # "uninitialized"
InitializedReadMatchesPhase == InitializedRead = (phase \in {"running", "completed"})
ReadOnlyRunning == phase = "running"

\* Source: Task stream and abandon events. Sink: ClineProvider.cancelTask.
\* Failure: abandonment hides an open stream from the cancel wait.
\* Failure: cleanup from a previous stream lets the cancel wait exit for a new stream.
\* Expect both reader rules to hold. Expect each fault to violate its reader rule.
\* Result: 5160 states pass. The stream fault fails after 30 states. The cleanup fault fails after 64.
\* Cost: under 1 minute for all configs. No new model bug. Task reader replay awaits issue 1804.
StreamingRead == stream \in {"live", "clean"}
CleanupRead == stream = "clean"
OpenStreamVisible == StreamingRead = (stream # "none")
CleanupBelongsToOpenStream == CleanupRead = (stream = "clean")
HideAbandonedStream == (stream # "none") /\ ~abandoned
UseOldCleanup == (stream = "clean") \/ gen > 1

\* Source: Task.requestAbandon. Sink: Task.postRunEvent.
\* Failure: a rejected event changes the task state.
\* Expect a rejected abandon to preserve state. Expect the fault to change the latch.
\* Result: 5160 states pass. The fault fails after 8 states. No new model bug.
\* Cost: under 1 minute for all configs. Code replay: Task.run-shadow.spec.ts.
RejectedAbandonLatch == abandoned
RejectAbandon == /\ ~abort /\ abandoned' = RejectedAbandonLatch
                 /\ UNCHANGED <<phase, gen, stream, ask, lastComp, abort, disposed, reason, ghosts>>
RejectedEventKeepsState == [][RejectAbandon => UNCHANGED vars]_vars
CommitRejectedAbandon == TRUE

MCNext == (Next \/ RejectAbandon) /\ n' <= MaxAsks /\ gen' <= MaxGen
MCSpec == Init /\ [][MCNext]_vars

====
