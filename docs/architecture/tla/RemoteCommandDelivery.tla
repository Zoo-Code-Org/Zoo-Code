---- MODULE RemoteCommandDelivery ----
\* Subsystem: executeRemoteCommand in packages/core/src/zoo-remote-control/executeRemoteCommand.ts.
\* Source: one remote command that the server delivers twice, because its result can get lost.
\* Sinks: the callbacks of ZooRemoteCommandHost, submitMessage of the open task, and ackCommand.
\* Modeled: a message that switches the mode first, a switch or stop, and a start or resume ("replace").
\* Between all steps the user can open another task, answer the ask, or end the session and start a new one.
\* Oracle: the host. It can fail before it changes something, or after it.
\* Abstraction: a reopened copy of a task is another task here, because each has its own instanceId.
\* Failure 1: a redelivery changes something, or sends the text, a second time.
\* Failure 2: a redelivery reaches another task than the one that was open at the first try.
\* Failure 3: the command changes something after its session ended.
\* Failure 4: the text goes out before the mode is on.
\* Failure 5: the text goes to a task that is not open any more, or answers another ask.
\* Failure 6: the sender hears "acked" for an action that did not land, or "failed" for one that did.
\* Failure 7: one delivery sends two results.
\* Invariants, in the same order: AtMostOnce, OnlyFirstTask, NoLateEffect, ModeBeforeText, NoStrayText,
\* HonestResult, OneResult.
\* An action lands when the host reports that it is complete. A change that began and then failed did not land.
\* Variants: each takes one guard away. ForgetFirstTry: a retry goes by what is open now. ForgetResult: a command
\* that began a change leaves no final result. ForgetFailure: the same, only when the change then failed. NoWait: a
\* duplicate does not wait. NoSessionCheck: the guard ignores the session. TextFirst: the text goes before the mode.
\* AwaitAfterCheck: a wait between check and send. DoubleResult: a refusal whose ack rejects is reported again.
\* Expected before the run: nothing new in the code, because the spec was written after the reviews of #3149.
\* FOUND: Fixed passes all 7 invariants over 4284 distinct states. Each variant fails: ForgetFirstTry (OnlyFirstTask),
\* ForgetResult, ForgetFailure and NoWait (AtMostOnce), NoSessionCheck (NoLateEffect), TextFirst (ModeBeforeText),
\* AwaitAfterCheck (NoStrayText), DoubleResult (OneResult). No new fault in the code.
\* The first OnlyFirstTask compared only the touched tasks with each other. ForgetFirstTry passed it, so the
\* invariant was vacuous. `meant` fixed that.
\* Replay: DoubleResult was real. The fix is in the same commit as this spec. The other variants were fixed before.
\* Property test: "$type delivered twice" in executeRemoteCommand.spec.ts checks the same invariants on the code.
\* Cost: 15 s for 10 TLC runs.
\* Review of #3149: threads 5119124879, 5119179403, 5119239238, 5119355952 and the note on a refused ack: added 5.
\* Gap 2: 5119355943 needs two commands, and the caller runs them one at a time. 5119179398 is a rule for the host,
\* which is an oracle here.
\* Findings about this spec: 5119595181, a switch or start could not fail after it began. Added ForgetFailure.
\* #2014 adds the task that was open when the command arrived, so a start or resume is bound too. ReplaceAny takes
\* that away and fails OnlyFirstTask. Review thread 5119320040: added 1.
\* Totals: covered 0, added 7, gap 2.
\* Out of scope: a start or resume may go on when that task was closed, or reopened as a copy with the same ID.
\* executeRemoteCommand.spec.ts tests both, and remoteCommandQueue.spec.ts tests the record of each arrival.
EXTENDS Naturals
CONSTANT Variant
VARIABLES kind, open, ask, epoch, record, first, meant, pc, born, changes, texts, touched, late, stray, landed, told, lied
vars == <<kind, open, ask, epoch, record, first, meant, pc, born, changes, texts, touched, late, stray, landed, told, lied>>

Deliveries == {1, 2}
Kinds == {"message", "switch", "replace"}
\* A start or resume closes the open task, so it is bound to the one it may close.
Bound == kind # "replace" \/ Variant # "ReplaceAny"
Live(d) == born[d] = epoch
\* `meant` is what was open at the first try. `first` is what the code remembers of it.
\* `record` is the entry in handledCommands: "none", "running", "unfinished", "acked" or "failed".
Kept == {"acked", "failed"}

Init ==
    /\ kind \in Kinds
    /\ open = 1 /\ ask = 1 /\ epoch = 1
    /\ record = "none" /\ first = 0 /\ meant = 0
    /\ pc = [d \in Deliveries |-> "new"] /\ born = [d \in Deliveries |-> 0]
    /\ changes = 0 /\ texts = 0 /\ touched = {}
    /\ late = FALSE /\ stray = FALSE /\ landed = FALSE
    /\ told = [d \in Deliveries |-> 0] /\ lied = FALSE

\* ---- What the user does ----
OpenTask == open < 3 /\ open' = open + 1
    /\ UNCHANGED <<kind, ask, epoch, record, first, meant, pc, born, changes, texts, touched, late, stray, landed, told, lied>>
AnswerAsk == ask = 1 /\ ask' = 2
    /\ UNCHANGED <<kind, open, epoch, record, first, meant, pc, born, changes, texts, touched, late, stray, landed, told, lied>>
NextSession == epoch = 1 /\ epoch' = 2
    /\ UNCHANGED <<kind, open, ask, record, first, meant, pc, born, changes, texts, touched, late, stray, landed, told, lied>>

\* ---- Results ----
\* Only a live session hears a result. `n` is 2 when a rejected refusal is reported again.
Tell(d, result, n) ==
    /\ told' = [told EXCEPT ![d] = IF Live(d) THEN @ + n ELSE @]
    /\ lied' = (lied \/ (Live(d) /\ (result = "acked") # landed'))

Rest == <<kind, open, ask, epoch, born, meant>>
Effects == <<changes, texts, touched, late, stray, landed>>

\* Nothing was changed, so a later delivery may try again, for the same task.
Refuse(d) ==
    /\ record' = (IF Variant = "ForgetFirstTry" THEN "none" ELSE "unfinished")
    /\ pc' = [pc EXCEPT ![d] = "done"]
    /\ UNCHANGED <<Rest, first, Effects>>
    /\ \E rejected \in BOOLEAN: Tell(d, "failed", IF rejected /\ Variant = "DoubleResult" THEN 2 ELSE 1)

\* The command may have changed something, so its result is final.
Settle(d, result) ==
    /\ record' = (IF Variant = "ForgetResult" \/ (Variant = "ForgetFailure" /\ result = "failed")
                   THEN "unfinished" ELSE result)
    /\ pc' = [pc EXCEPT ![d] = "done"]

\* ---- One delivery ----
\* It arrives in the session that is on, waits for the one before it, and repeats a result that is final.
Arrive(d) ==
    /\ pc[d] = "new" /\ (d = 1 \/ pc[1] # "new")
    /\ born' = [born EXCEPT ![d] = epoch] /\ pc' = [pc EXCEPT ![d] = "waiting"]
    /\ UNCHANGED <<kind, open, ask, epoch, record, first, meant, Effects, told, lied>>

Begin(d) ==
    /\ pc[d] = "waiting" /\ (record # "running" \/ Variant = "NoWait")
    /\ IF ~Live(d)
        THEN pc' = [pc EXCEPT ![d] = "done"] /\ UNCHANGED <<Rest, record, first, Effects, told, lied>>
        ELSE IF record \in Kept
        THEN /\ pc' = [pc EXCEPT ![d] = "done"]
             /\ UNCHANGED <<Rest, record, first, Effects>>
             /\ Tell(d, record, 1)
        ELSE /\ first' = (IF record = "none" THEN open ELSE first)
             /\ meant' = (IF meant = 0 THEN open ELSE meant)
             /\ record' = "running" /\ pc' = [pc EXCEPT ![d] = "preparing"]
             /\ UNCHANGED <<kind, open, ask, epoch, born, Effects, told, lied>>

\* The guard that the host calls right before it changes something.
MayChange(d) == (Live(d) \/ Variant = "NoSessionCheck") /\ (Bound => open = first)
MaySend(d) == Live(d) /\ open = first /\ ask = 1

\* The host failed, or its guard refused.
Fail(d) == pc[d] = "preparing" /\ Refuse(d)

Send(d, at) ==
    /\ texts' = texts + 1 /\ touched' = touched \cup {at}
    /\ stray' = (stray \/ open # at \/ ask # 1)
    /\ late' = (late \/ ~Live(d))

Change(d) ==
    /\ pc[d] = "preparing" /\ MayChange(d) /\ (kind = "message" => ask = 1)
    /\ UNCHANGED <<kind, ask, epoch, record, first, meant, born, told, lied>>
    /\ IF kind = "message" /\ Variant = "TextFirst"
        THEN Send(d, open) /\ UNCHANGED <<open, changes, landed>> /\ pc' = [pc EXCEPT ![d] = "changed"]
        ELSE /\ changes' = changes + 1
             /\ touched' = touched \cup {open}
             /\ open' = (IF kind = "replace" THEN 4 ELSE open)
             /\ late' = (late \/ ~Live(d))
             /\ UNCHANGED <<texts, stray, landed>>
             /\ pc' = [pc EXCEPT ![d] = "changed"]

\* The host began the change, and now it completes or fails. A message goes out only after that: its checks and
\* the send are one step, because no `await` is between them.
AfterChange(d) ==
    /\ pc[d] = "changed" /\ UNCHANGED <<kind, open, ask, epoch, first, meant, born>>
    /\ \/ /\ kind # "message"
          /\ landed' = TRUE /\ UNCHANGED <<changes, texts, touched, late, stray, record, told, lied>>
          /\ pc' = [pc EXCEPT ![d] = "landed"]
       \/ /\ kind = "message" /\ Variant = "AwaitAfterCheck" /\ MaySend(d)
          /\ pc' = [pc EXCEPT ![d] = "checked"] /\ UNCHANGED <<record, Effects, told, lied>>
       \/ /\ kind = "message" /\ Variant \notin {"AwaitAfterCheck", "TextFirst"} /\ MaySend(d)
          /\ Send(d, open) /\ landed' = TRUE /\ UNCHANGED <<changes, record, told, lied>>
          /\ pc' = [pc EXCEPT ![d] = "landed"]
       \/ /\ kind = "message" /\ Variant = "TextFirst"
          /\ changes' = changes + 1 /\ landed' = TRUE /\ UNCHANGED <<texts, touched, late, stray, record, told, lied>>
          /\ pc' = [pc EXCEPT ![d] = "landed"]
       \/ UNCHANGED Effects /\ Settle(d, "failed") /\ Tell(d, "failed", 1)

\* Only with AwaitAfterCheck: the task was bound before the wait.
SendLate(d) ==
    /\ pc[d] = "checked" /\ Send(d, first) /\ landed' = TRUE
    /\ pc' = [pc EXCEPT ![d] = "landed"]
    /\ UNCHANGED <<kind, open, ask, epoch, record, first, meant, born, changes, told, lied>>

Finish(d) ==
    /\ pc[d] = "landed" /\ UNCHANGED <<Rest, first, Effects>>
    /\ Settle(d, "acked") /\ Tell(d, "acked", 1)

Next ==
    \/ OpenTask \/ AnswerAsk \/ NextSession
    \/ \E d \in Deliveries:
        Arrive(d) \/ Begin(d) \/ Fail(d) \/ Change(d) \/ AfterChange(d) \/ SendLate(d) \/ Finish(d)
Spec == Init /\ [][Next]_vars

AtMostOnce == changes <= 1 /\ texts <= 1
OnlyFirstTask == touched \subseteq {meant}
NoLateEffect == ~late
ModeBeforeText == texts > 0 => changes > 0
NoStrayText == ~stray
HonestResult == ~lied
OneResult == \A d \in Deliveries: told[d] <= 1
====
