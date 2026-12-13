---- MODULE QueuedMessageSlot ----
\* Models the path of a queued message after it leaves the queue, in src/core/task/Task.ts.
\* Source: processQueuedMessages and the "drained" handler call submitQueuedMessage. Its setTimeout
\* calls submitUserMessage, which calls handleWebviewAskResponse and writes the response slot.
\* Sink: the ask() poll reads the slot and hands the text to the ask's caller.
\* Rule: the slot holds one response. Each ask reads it at most once. A new ask clears the slot first.
\* Failure: two messages queued in the same tick collapse into one send, so the first message's
\* response is lost. The second write replaces the first before the ask polls.
\* A drained message with no ask waiting is lost too: the next ask clears it, or a click replaces it.
\* Invariant NoLoss: each message is queued, scheduled, in the slot, or delivered. None is lost.
\* Invariant DeliveredOnce: an ask consumer receives each message at most once.
\* Invariant InOrder: the consumers receive the messages in queue order.
\* Property DrainOnlyForLiveAsk: a message leaves the queue only while the slot is free
\* and no drained message is scheduled or unread. The name stays for the first version.
\* Modes: Overwrite is the code before the fix. Fix has the guards: the drain gate (the slot is
\* free, no drained message is in flight), the slot return when a new ask starts, and the slot
\* return when a click ends an ask. Each other mode is Fix minus one guard, or TailReturn.
\* UngatedDrain removes the whole drain gate. The slot return before a direct send is code-only:
\* no action models it, and no sabotage cfg tests it.
\* Expected before the run: Overwrite fails NoLoss and DrainOnlyForLiveAsk. Fix holds all.
\* NoInflight, NoSlotFree, NoStartReturn and NoClickReturn fail NoLoss. UngatedDrain fails
\* DrainOnlyForLiveAsk. TailReturn fails InOrder.
\* Result: QueuedMessageSlot.cfg (Fix) passes in 20 states. NoClickReturn fails NoLoss in 8
\* states. NoInflight fails NoLoss and InOrder in 4 states. NoSlotFree fails NoLoss in 6 states.
\* NoStartReturn fails NoLoss in 6 states. Overwrite fails NoLoss in 4 states (Drain, Write,
\* AskStart: a drain with no ask is cleared) and DrainOnlyForLiveAsk in 4 states (Drain, Drain,
\* Write, Write: the second write replaces the first). UngatedDrain fails DrainOnlyForLiveAsk
\* in 4 states. UngatedDrain violates DrainOnlyForLiveAsk. TailReturn fails InOrder in 57 states.
\* Replay on the code before the fix: ask-queued-message-slot.spec.ts. The ask resolved with the
\* second text only, and a drain with no ask was dropped by the next ask. Both leak. No false alarm.
\* Review: 0 covered, 0 added, 0 gap (first version).
\* Not modeled: the message text, a direct webview message that was not queued, an abort, and the
\* poll interval (a poll can run at any time while an ask waits).
\* Code check (step 10): ask-queued-message-slot.spec.ts runs the drains, writes, clicks and ask
\* starts in every order on the real Task.
\* Cost: each run takes under 5 seconds. Agent time is not measured.
\* QueueDrainRetry.tla models the drain up to the send. This spec models the delivery of that send.

EXTENDS Naturals, Sequences

CONSTANTS Mode, MaxMsgs

Ids == 1..MaxMsgs
VARIABLES queue, sched, slot, delivered, askLive
vars == <<queue, sched, slot, delivered, askLive>>

\* Each guard is on unless the mode removes it.
InflightGuard == Mode \notin {"Overwrite", "NoInflight", "UngatedDrain"}
SlotFreeGuard == Mode \notin {"Overwrite", "NoSlotFree", "UngatedDrain"}
StartReturns == Mode \notin {"Overwrite", "NoStartReturn"}
ClickReturns == Mode \notin {"Overwrite", "NoClickReturn"}
TailReturns == Mode = "TailReturn"

\* True when the sequence holds the message.
Holds(s, i) == \E k \in 1..Len(s) : s[k] = i
\* A returned message goes back to the front of the queue, before the messages behind it.
ReturnTo(m, q) == IF TailReturns THEN q \o m ELSE m \o q

\* The queue holds 1..n in order.
RECURSIVE UpTo(_)
UpTo(n) == IF n = 0 THEN <<>> ELSE Append(UpTo(n - 1), n)

Init == /\ queue = UpTo(MaxMsgs)
        /\ sched = <<>>
        /\ slot = <<>>
        /\ delivered = <<>>
        /\ askLive = FALSE

\* A tool drains the head of the queue. The write is scheduled for a later tick.
Drain == /\ queue # <<>>
         /\ (~InflightGuard \/ sched = <<>>)
         /\ (~SlotFreeGuard \/ slot = <<>>)
         /\ sched' = Append(sched, Head(queue))
         /\ queue' = Tail(queue)
         /\ UNCHANGED <<slot, delivered, askLive>>

\* The scheduled write lands in the slot. Before the fix it replaces an unread message.
Write == /\ sched # <<>>
         /\ slot' = <<Head(sched)>>
         /\ sched' = Tail(sched)
         /\ UNCHANGED <<queue, delivered, askLive>>

\* The ask polls, reads the slot, and ends with that response.
Poll == /\ askLive
        /\ slot # <<>>
        /\ delivered' = Append(delivered, Head(slot))
        /\ slot' = <<>>
        /\ askLive' = FALSE
        /\ UNCHANGED <<queue, sched>>

\* The slot empties. With the guard on, an unread message returns to the queue first.
\* Before the fix the message is lost.
SlotEmpties(guard) ==
    IF slot = <<>> THEN UNCHANGED <<queue, slot>>
    ELSE IF guard THEN (/\ queue' = ReturnTo(slot, queue) /\ slot' = <<>>)
         ELSE (/\ slot' = <<>> /\ UNCHANGED queue)

\* An ask ends by a click.
Click == /\ askLive
         /\ askLive' = FALSE
         /\ SlotEmpties(ClickReturns)
         /\ UNCHANGED <<sched, delivered>>

\* A new ask begins.
AskStart == /\ ~askLive
            /\ askLive' = TRUE
            /\ SlotEmpties(StartReturns)
            /\ UNCHANGED <<sched, delivered>>

Next == Drain \/ Write \/ Poll \/ Click \/ AskStart

Spec == Init /\ [][Next]_vars

TypeOK == /\ queue \in Seq(Ids) /\ sched \in Seq(Ids) /\ slot \in Seq(Ids)
          /\ Len(slot) <= 1 /\ Len(sched) <= MaxMsgs
          /\ delivered \in Seq(Ids) /\ askLive \in BOOLEAN

NoLoss == \A i \in Ids : Holds(queue, i) \/ Holds(sched, i) \/ slot = <<i>> \/ Holds(delivered, i)
DeliveredOnce == \A a, b \in 1..Len(delivered) : a # b => delivered[a] # delivered[b]
InOrder == \A k \in 1..(Len(delivered) - 1) : delivered[k] < delivered[k + 1]
DrainOnlyForLiveAsk == [][Drain => (slot = <<>> /\ sched = <<>>)]_vars

====
