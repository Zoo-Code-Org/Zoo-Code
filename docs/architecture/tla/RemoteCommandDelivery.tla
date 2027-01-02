---- MODULE RemoteCommandDelivery ----
\* Subsystem: executeRemoteCommand in packages/core/src/zoo-remote-control/executeRemoteCommand.ts.
\* Source: one remote command that the server delivers twice, because its result can get lost.
\* Sinks: the callbacks of ZooRemoteCommandHost, submitMessage of the open task, and ackCommand.
\* Modeled: a message that switches the mode first, a mode or model switch that names no
\* task, a stop or named switch ("stop"), a start or resume ("replace"), and the end of the session.
\* Between all steps the user can open another task, answer the ask, or end the session and start a new one.
\* Oracle: the host. It can fail before it changes something, or after it.
\* Abstraction: a reopened copy of a task is another task here, because each has its own instanceId.
\* Failure 1: a redelivery changes something, or sends the text, a second time.
\* Failure 2: a command reaches another task than the one it was for at the first try.
\* Failure 3: the command changes something after its session ended.
\* Failure 4: the text goes out before the mode is on.
\* Failure 5: the text goes to a task that is not open any more, or answers another ask.
\* Failure 6: the sender hears "acked" for an action that did not land, or "failed" for one that did.
\* Failure 7: one delivery sends two results.
\* Invariants, in the same order: AtMostOnce, OnlyFirstTask, NoLateEffect, ModeBeforeText, NoStrayText,
\* HonestResult, OneResult.
\* An action lands when the host reports that it is complete. A change that began and then failed did not land.
\* Variants: RemoteCommandDeliveryMC.tla has the guards and actions that each config weakens.
\* Expected before the run: nothing new in the code, because the spec was written after the reviews of #3149.
\* FOUND: the design passes all 7 invariants over 15872 distinct states. Each variant fails: ForgetFirstTry,
\* ReplaceAny, TargetAtBegin, SwitchAtBegin and LastArrival (OnlyFirstTask), ForgetResult, ForgetFailure, ForgetEnd
\* and NoWait (AtMostOnce),
\* NoSessionCheck (NoLateEffect), TextFirst (ModeBeforeText), AwaitAfterCheck (NoStrayText), DoubleResult and
\* DoubleEnd (OneResult).
\* The first OnlyFirstTask compared only the touched tasks with each other. ForgetFirstTry passed it, so the
\* invariant was vacuous. `meant` fixed that.
\* Replay: DoubleResult and ForgetEnd were real, and executeRemoteCommand.spec.ts has a test for each. Reviews found
\* both, not TLC. The other variants were fixed before.
\* Property test: "$type delivered twice" in executeRemoteCommand.spec.ts checks the same invariants on the code.
\* Cost: 23 s for 15 TLC runs.
\* Review of #3149: threads 5119124879, 5119179403, 5119239238, 5119355952 and the note on a refused ack: added 5.
\* Gap 2: 5119355943 needs two commands, and the caller runs them one at a time. 5119179398 is a rule for the host,
\* which is an oracle here.
\* Findings about this spec: 5119595181, a switch or start could not fail after it began. Added ForgetFailure.
\* 5119656385: the variants moved to the MC module. An end that fails after the session ended: added ForgetEnd.
\* #2014 adds the task that was open when the command arrived, so a start or resume is bound too. ReplaceAny takes
\* that away. Review thread 5119320040: added 1. 5119717981, the target was taken at the first try and not at the
\* arrival: added `seen` and TargetAtBegin. 5119992226, a redelivery in a later session went by its own arrival when the
\* first delivery never had its turn: added LastArrival. That one was real.
\* 5120135949 and 5120135956, one finding: the record of the first arrival has to follow a start that replaced its task,
\* also over two later sessions. That needs two commands: a gap here, and remoteCommandQueue.spec.ts tests it.
\* 5120503665, about this spec: the result of an ended session was not counted. Added `Hears` and DoubleEnd.
\* 5121824020, about this spec: a switch that names no task was bound at its first try, and the code binds it at its
\* arrival. Split "switch" from "stop", and added SwitchAtBegin.
\* Totals: covered 0, added 13, gap 3.
\* Out of scope: a start or resume may go on when that task was closed, or reopened as a copy with the same ID.
\* executeRemoteCommand.spec.ts tests both, and remoteCommandQueue.spec.ts tests the record of each arrival.
EXTENDS Naturals
VARIABLES kind, open, ask, epoch, record, first, meant, pc, born, seen, changes, texts, touched, late, stray, landed, told, lied
vars == <<kind, open, ask, epoch, record, first, meant, pc, born, seen, changes, texts, touched, late, stray, landed, told, lied>>

Deliveries == {1, 2}
Kinds == {"message", "switch", "stop", "replace", "end"}
\* A start or resume closes the open task, so it is bound to the one it may close. The end of a session is for no task.
Bound == kind # "end"
Live(d) == born[d] = epoch
\* `seen` is what was open when a delivery arrived. `meant` is the task that the first try is for, and `first` is
\* what the code remembers of it.
\* `record` is the entry in handledCommands: "none", "running", "unfinished", "acked" or "failed".
Kept == {"acked", "failed"}

\* ---- The guards, which the MC module can weaken ----
\* A start or resume is for the task that was open when it first arrived. It can wait for other commands after that,
\* and its session can end before its turn. A switch that names no task is for the one that was open when the delivery
\* of its first try arrived. The others name their task, which is open when they begin.
Meant(d) == CASE kind = "replace" -> seen[1] [] kind = "switch" -> seen[d] [] OTHER -> open
Target(d) == Meant(d)
\* A refused command may be tried again, and the record keeps what was open at its first try.
AfterRefusal == "unfinished"
\* A command that began a change may not run again, so its result is kept.
Final(result) == result
\* A session that ended did end, also when the host then fails.
CanFailAfterChange == kind # "end"
\* A duplicate waits while another delivery runs.
MustWait == record = "running"
\* The command belongs to the session that it arrived in.
InItsSession(d) == Live(d)
\* How many results a command that landed sends.
LandedResults == 1
\* How many results a refusal sends. `rejected` is TRUE when the first could not be delivered.
RefusalResults(rejected) == 1

Init ==
    /\ kind \in Kinds
    /\ open = 1 /\ ask = 1 /\ epoch = 1
    /\ record = "none" /\ first = 0 /\ meant = 0
    /\ pc = [d \in Deliveries |-> "new"] /\ born = [d \in Deliveries |-> 0]
    /\ seen = [d \in Deliveries |-> 0]
    /\ changes = 0 /\ texts = 0 /\ touched = {}
    /\ late = FALSE /\ stray = FALSE /\ landed = FALSE
    /\ told = [d \in Deliveries |-> 0] /\ lied = FALSE

\* ---- What the user does ----
OpenTask == open < 3 /\ open' = open + 1
    /\ UNCHANGED <<kind, ask, epoch, record, first, meant, pc, born, seen, changes, texts, touched, late, stray, landed, told, lied>>
AnswerAsk == ask = 1 /\ ask' = 2
    /\ UNCHANGED <<kind, open, epoch, record, first, meant, pc, born, seen, changes, texts, touched, late, stray, landed, told, lied>>
NextSession == epoch = 1 /\ epoch' = 2
    /\ UNCHANGED <<kind, open, ask, record, first, meant, pc, born, seen, changes, texts, touched, late, stray, landed, told, lied>>

\* ---- Results ----
\* Only a live session hears one of the `n` results. The end of a session also reports its own, after it ended it.
Hears(d) == Live(d) \/ (kind = "end" /\ pc[d] = "landed")
Tell(d, result, n) ==
    /\ told' = [told EXCEPT ![d] = IF Hears(d) THEN @ + n ELSE @]
    /\ lied' = (lied \/ (Hears(d) /\ (result = "acked") # landed'))

Rest == <<kind, open, ask, epoch, born, seen, meant>>
Effects == <<changes, texts, touched, late, stray, landed>>

\* Nothing was changed, so a later delivery may try again, for the same task.
Refuse(d) ==
    /\ record' = AfterRefusal
    /\ pc' = [pc EXCEPT ![d] = "done"]
    /\ UNCHANGED <<Rest, first, Effects>>
    /\ \E rejected \in BOOLEAN: Tell(d, "failed", RefusalResults(rejected))

\* The command may have changed something, so its result is final.
Settle(d, result) ==
    /\ record' = Final(result)
    /\ pc' = [pc EXCEPT ![d] = "done"]

\* ---- One delivery ----
\* It arrives in the session that is on, waits for the one before it, and repeats a result that is final.
Arrive(d) ==
    /\ pc[d] = "new" /\ (d = 1 \/ pc[1] # "new")
    /\ born' = [born EXCEPT ![d] = epoch] /\ seen' = [seen EXCEPT ![d] = open]
    /\ pc' = [pc EXCEPT ![d] = "waiting"]
    /\ UNCHANGED <<kind, open, ask, epoch, record, first, meant, Effects, told, lied>>

Begin(d) ==
    /\ pc[d] = "waiting" /\ ~MustWait
    /\ IF ~Live(d)
        THEN pc' = [pc EXCEPT ![d] = "done"] /\ UNCHANGED <<Rest, record, first, Effects, told, lied>>
        ELSE IF record \in Kept
        THEN /\ pc' = [pc EXCEPT ![d] = "done"]
             /\ UNCHANGED <<Rest, record, first, Effects>>
             /\ Tell(d, record, 1)
        ELSE /\ first' = (IF record = "none" THEN Target(d) ELSE first)
             /\ meant' = (IF meant = 0 THEN Meant(d) ELSE meant)
             /\ record' = "running" /\ pc' = [pc EXCEPT ![d] = "preparing"]
             /\ UNCHANGED <<kind, open, ask, epoch, born, seen, Effects, told, lied>>

\* The guard that the host calls right before it changes something.
MayChange(d) == InItsSession(d) /\ (Bound => open = first)
MaySend(d) == Live(d) /\ open = first /\ ask = 1

\* The host failed, or its guard refused.
Fail(d) == pc[d] = "preparing" /\ Refuse(d)

Send(d, at) ==
    /\ texts' = texts + 1 /\ touched' = touched \cup {at}
    /\ stray' = (stray \/ open # at \/ ask # 1)
    /\ late' = (late \/ ~Live(d))

Change(d) ==
    /\ pc[d] = "preparing" /\ MayChange(d) /\ (kind = "message" => ask = 1)
    /\ changes' = changes + 1
    /\ touched' = (IF kind = "end" THEN touched ELSE touched \cup {open})
    /\ open' = (IF kind = "replace" THEN 4 ELSE open)
    /\ epoch' = (IF kind = "end" THEN epoch + 1 ELSE epoch)
    /\ late' = (late \/ ~Live(d))
    /\ pc' = [pc EXCEPT ![d] = "changed"]
    /\ UNCHANGED <<kind, ask, record, first, meant, born, seen, texts, stray, landed, told, lied>>

\* The host began the change, and now it completes or fails. A message goes out only after that: its checks and
\* the send are one step, because no `await` is between them.
AfterChange(d) ==
    /\ pc[d] = "changed" /\ UNCHANGED <<Rest, first>>
    /\ \/ /\ landed' = TRUE /\ pc' = [pc EXCEPT ![d] = "landed"] /\ UNCHANGED <<changes, record, told, lied>>
          /\ IF kind = "message" THEN MaySend(d) /\ Send(d, open) ELSE UNCHANGED <<texts, touched, late, stray>>
       \/ CanFailAfterChange /\ UNCHANGED Effects /\ Settle(d, "failed") /\ Tell(d, "failed", 1)

Finish(d) ==
    /\ pc[d] = "landed" /\ UNCHANGED <<Rest, first, Effects>>
    /\ Settle(d, "acked") /\ Tell(d, "acked", LandedResults)

Next ==
    \/ OpenTask \/ AnswerAsk \/ NextSession
    \/ \E d \in Deliveries:
        Arrive(d) \/ Begin(d) \/ Fail(d) \/ Change(d) \/ AfterChange(d) \/ Finish(d)
Spec == Init /\ [][Next]_vars

AtMostOnce == changes <= 1 /\ texts <= 1
OnlyFirstTask == touched \subseteq {meant}
NoLateEffect == ~late
ModeBeforeText == texts > 0 => changes > 0
NoStrayText == ~stray
HonestResult == ~lied
OneResult == \A d \in Deliveries: told[d] <= 1
====
