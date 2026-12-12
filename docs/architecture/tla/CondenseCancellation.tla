---- MODULE CondenseCancellation ----
(* Models the condense request lifecycle in src/core/task/Task.ts.          *)
(* Source: the summarization createMessage issued by condenseContextWithActiveApi *)
(* and attemptApiRequestWithActiveApi. Sink: cancelCurrentRequest, the drain *)
(* that cancelTask and abortTask disposal call.                              *)
(* Rule: a condense request issues only while the task is not cancelled, and *)
(* a result never applies once the task is cancelled.                        *)
(* Failure 1 (issue 1576): the request-scoped controller that the drain      *)
(* aborts does not exist between requests, so a condense issued there runs   *)
(* with no abort signal. Cancellation cannot stop it; it streams to the end  *)
(* and burns tokens on a task the user stopped.                              *)
(* Failure 2: a condense that settles on a cancelled task has its result     *)
(* applied: the history is overwritten and the result reported.              *)
(* Failure 3 (PR 2902 review, Task.ts:5687): cancellation finishes during    *)
(* preparation. The drain clears the previous controller; the code then      *)
(* installs a fresh controller with no further task-state check and issues   *)
(* on a cancelled task. The request carries a live signal, so the wired      *)
(* invariant alone cannot see it; the model must expose the sequence.        *)
(* Failure 4 (PR 2902 review thread r4857504642): cancellation lands after     *)
(* the last Task-side re-check but before the createMessage call: during the   *)
(* recovery environment and file reads, or during the token count inside      *)
(* manageContext. Crucially, the signal in metadata is already aborted, so     *)
(* the only guard that can help is the issue-boundary check in                 *)
(* summarizeConversation itself. A provider that ignores the signal (MiMo did  *)
(* not forward it) then runs the full request after the stop.                  *)
(* Invariant NoUnwiredCondense: every running condense carries a signal      *)
(* wired at issue time, so the drain can abort it.                           *)
(* Invariant NoIssueAfterCancel: no condense issues once the task is         *)
(* cancelled. The re-check switch models the two checks at their real        *)
(* positions: before a fresh controller is installed and after input         *)
(* collection, both before manageContext can issue. The boundary switch      *)
(* models the third check, in summarizeConversation immediately before       *)
(* createMessage, where the count phase has already run.                     *)
(* Invariant NoApplyAfterAbort: no condense result is applied after          *)
(* cancellation.                                                             *)
(* Switches: WiredIssue wires a signal at issue time. RecheckPrep guards     *)
(* Prepare with the task-state re-checks. GuardCount guards Issue with the   *)
(* signal re-check. GuardApply blocks Apply once cancelled.                  *)
(* Settlement is separate from signal cancellation: Cancel aborts the signal *)
(* but does not end the request. The transport may still settle after the    *)
(* abort (a server that finishes the response), so Complete stays enabled    *)
(* on a cancelled task. Only the application is forbidden. PR 2902 review    *)
(* thread r4839209675 asked for this split; NoCompleteAfterAbort assumed     *)
(* signal delivery stops the transport and was replaced by                   *)
(* NoIssueAfterCancel.                                                       *)
(* Expected before the run: base holds. Unwired fails NoUnwiredCondense at   *)
(* the first Issue. NoRecheck fails NoIssueAfterCancel on Cancel during      *)
(* preparation then Issue (the fresh-controller gap). NoCountGuard fails     *)
(* NoIssueAfterCancel on Cancel during the count then Issue (the issue-      *)
(* boundary gap). NoApplyGuard fails NoApplyAfterAbort on Cancel, late       *)
(* Complete, then Apply.                                                     *)
(* Result: base holds (18 distinct states). Each sabotage fails its named    *)
(* invariant and no other: Unwired at Issue, NoRecheck on Cancel during      *)
(* preparation then Install then Issue, NoCountGuard on Cancel during the   *)
(* count then Issue, NoApplyGuard on Cancel, late Complete, then Apply.      *)
(* The NoRecheck counterexample is the reproduction of Failure 3: the        *)
(* unfixed code installs the fresh controller with no check between the      *)
(* tools build and the issue, so the completed cancellation cannot stop the  *)
(* summarization. The fix adds the re-check before the install and after     *)
(* input collection on both the automatic and the recovery path. The        *)
(* NoCountGuard counterexample is the reproduction of Failure 4: the stop   *)
(* lands after the install, the signal in metadata is already aborted, and  *)
(* only the issue-boundary check in summarizeConversation can stop the      *)
(* createMessage call. The fix adds that check, moves both Started posts    *)
(* to just before manageContext, and makes MiMo forward the signal.          *)
(* Code replay: Task.condense-cancellation.spec.ts sweeps cancel before and  *)
(* during the condense on both entry points with a transport that honours    *)
(* the signal and one that ignores it; the signal and apply invariants fail  *)
(* on the unfixed tree and hold on the fixed tree. The controls keep the     *)
(* real history overwrite and assert the summary and condensation tags       *)
(* (PR 2902 review thread r4839209687). Regression cases cancel during tool  *)
(* loading and during input collection; the fixed code issues no request.    *)
(* Null result: the fixed bounded model finds no further failure.            *)
(* Simplify: no variable folds away. wired is request state, not a constant  *)
(* read (a constant read would pass under any override); issuedAfterCancel   *)
(* and appliedLate carry the order that one-state invariants cannot express; *)
(* applied gates the one-shot Apply. The old completedLate folded away once  *)
(* settlement stopped being a failure.                                       *)
(* Not modeled: repeated condense rounds, the summary text, the truncation   *)
(* fallback math, and which provider the request goes to. The truncation a   *)
(* cancelled condense computes locally is a pure function, so the model      *)
(* treats it as part of the discarded result; in the code both history       *)
(* overwrites sit behind assertContextManagementNotAborted, so a cancelled   *)
(* result never reaches the history. The honoring-transport outcome          *)
(* (the stream rejects at the abort) is stricter than the modeled late       *)
(* settlement, so the invariants hold there too.                             *)
(* Ratchet: 0 covered, 4 added, 1 gap. Added: r4839209663 (preparation      *)
(* phase, RecheckPrep, NoIssueAfterCancel), r4839209675 (settlement split,   *)
(* NoCompleteAfterAbort replaced), r4839209701 (same invariant for the       *)
(* Task.ts fix), r4857504642 (count phase, GuardCount, same invariant: the   *)
(* issue-boundary check in summarizeConversation). Gap: r4839209687        *)
(* is a test-harness assertion rule; the model cannot express assertion     *)
(* strength, so the fix lives in the spec file and the header replay note   *)
(* only cites it. Review: PR 2902 for issue 1576. Cost: spec and gate       *)
(* under one minute.                                                         *)
VARIABLES condense, wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate
vars == <<condense, wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

WiredIssue == TRUE
RecheckPrep == TRUE
GuardCount == TRUE
GuardApply == TRUE

Init == /\ condense = "none"
        /\ wired = FALSE
        /\ cancelled = FALSE
        /\ applied = FALSE
        /\ issuedAfterCancel = FALSE
        /\ appliedLate = FALSE
        /\ sigAborted = FALSE

\* Preparation: the entry guards passed and the request builds its prompt,
\* token count, and tool array. The phase gives Cancel a window between the
\* start of preparation and the issue.
BeginPrep == /\ condense = "none"
             /\ condense' = "preparing"
             /\ UNCHANGED <<wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

\* Prepare: preparation ends. The entry re-checks run before the
\* controller install; the model guards the following Install with
\* RecheckPrep, so Prepare only ends the phase.
Prepare == /\ condense = "preparing"
           /\ condense' = "prepared"
           /\ UNCHANGED <<wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

\* Install: the condense-scoped controller is installed and the metadata
\* signal is captured. A cancellation that landed in preparation cleared
\* the previous controller, so the fresh one starts un-aborted: the signal
\* is live even on a cancelled task. This is why Failure 3 needs its own
\* guard; the issue-boundary check alone cannot see it.
Install == /\ condense = "prepared"
           /\ (RecheckPrep => ~cancelled)
           /\ condense' = "installed"
           /\ wired' = TRUE
           /\ sigAborted' = FALSE
           /\ UNCHANGED <<cancelled, applied, issuedAfterCancel, appliedLate>>

\* BeginCount: the Task-side re-checks passed and manageContext starts. It
\* waits on the token count before summarizeConversation can issue, so the
\* phase gives Cancel its second window, after the last Task-side check.
BeginCount == /\ condense = "installed"
              /\ condense' = "counting"
              /\ UNCHANGED <<wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

\* Counted: the token count in manageContext settles. The entry re-checks
\* have passed, so Cancel can land here or in the remaining awaits before
\* the issue. GuardCount models the issue-boundary signal check in
\* summarizeConversation immediately before createMessage: with it a
\* cancelled task cannot issue; without it the request issues on an already
\* aborted signal (review thread r4857504642). The signal check reads
\* sigAborted, not cancelled: sigAborted holds only when the stop landed
\* after the install captured the signal, so the two guards stay separate
\* and each sabotage fails alone.
Counted == /\ condense = "counting"
           /\ condense' = "counted"
           /\ UNCHANGED <<wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

\* Issue: the summarization createMessage call. In the code this is the
\* createMessage inside summarizeConversation, reached only through
\* Counted, so the guards on Prepare and Counted are the only task-state
\* checks before it. Without them the unfixed code issues: the fresh
\* controller starts un-aborted, so the completed cancellation cannot stop
\* this request (Failure 3), and a cancellation during the count leaves an
\* aborted signal in metadata (Failure 4).
Issue == /\ condense = "counted"
         /\ (GuardCount => ~sigAborted)
         /\ condense' = "running"
         /\ wired' = WiredIssue
         /\ issuedAfterCancel' = (issuedAfterCancel \/ cancelled)
         /\ UNCHANGED <<sigAborted, cancelled, applied, appliedLate>>

\* The drain: cancelCurrentRequest aborts a wired request's signal and
\* clears the controller. Settlement is the transport's business and is
\* modelled separately: the request may still settle after the abort, so the
\* phase does not move.
Cancel == /\ ~cancelled
          /\ cancelled' = TRUE
          /\ sigAborted' = (sigAborted \/ wired)
          /\ UNCHANGED <<condense, wired, applied, issuedAfterCancel, appliedLate>>

\* Settlement: the stream finishes. It may land after cancellation (an
\* ignoring transport settles late); a settled result on a cancelled task is
\* only discarded, never applied.
Complete == /\ condense = "running"
            /\ condense' = "done"
            /\ UNCHANGED <<wired, sigAborted, cancelled, applied, issuedAfterCancel, appliedLate>>

\* One apply per condense. The fixed guard refuses a cancelled condense:
\* assertContextManagementNotAborted throws before the history overwrite.
Apply == /\ condense = "done"
         /\ ~applied
         /\ (GuardApply => ~cancelled)
         /\ applied' = TRUE
         /\ appliedLate' = (appliedLate \/ cancelled)
         /\ UNCHANGED <<condense, wired, sigAborted, cancelled, issuedAfterCancel>>

Next == BeginPrep \/ Prepare \/ Install \/ BeginCount \/ Counted \/ Issue \/ Cancel \/ Complete \/ Apply
Spec == Init /\ [][Next]_vars

TypeOK == /\ condense \in {"none", "preparing", "prepared", "installed", "counting", "counted", "running", "done"}
          /\ wired \in BOOLEAN
          /\ sigAborted \in BOOLEAN
          /\ cancelled \in BOOLEAN
          /\ applied \in BOOLEAN
          /\ issuedAfterCancel \in BOOLEAN
          /\ appliedLate \in BOOLEAN

NoUnwiredCondense == condense = "running" => wired
NoIssueAfterCancel == ~issuedAfterCancel
NoApplyAfterAbort == ~appliedLate
====
