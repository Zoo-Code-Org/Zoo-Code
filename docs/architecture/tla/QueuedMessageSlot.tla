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
\* Invariant QueuedInOrder: the consumers receive the queued messages in queue order.
\* A direct text can fall between two queued texts. The code does that: a direct send
\* answers a live ask at once. So InOrder reads the queued ids only.
\* Property DrainOnlyForLiveAsk: a message leaves the queue only while the slot is free
\* and no drained message is scheduled or unread. The name stays for the first version.
\* Modes: the mode constants come from QueuedMessageSlotMC.tla. Overwrite is the code before
\* the fix. Fix has the guards: the drain gate (the slot is free, no drained message is in
\* flight), the slot return when a new ask starts, the slot return when a click ends an ask,
\* the slot return before a direct send, and the stale scheduled write. Each other mode is Fix
\* minus one guard, or TailReturn. UngatedDrain removes the whole drain gate.
\* Expected before the run: Overwrite fails NoLoss. Fix holds all.
\* NoInflight, NoSlotFree, NoStartReturn, NoClickReturn and NoDirectReturn fail NoLoss.
\* StaleWrite fails DeliveredOnce. UngatedDrain fails DrainOnlyForLiveAsk.
\* TailReturn fails InOrder. DirectOnly fails only DeliveredOnce: a direct send with no ask can
\* write a response that only a later ask reads, and the stale write still returns its message.
\* Result (first version): QueuedMessageSlot.cfg (Fix) passed in 20 states. NoClickReturn failed
\* NoLoss in 8 states. NoInflight failed NoLoss and InOrder in 4 states. NoSlotFree failed NoLoss
\* in 6 states. NoStartReturn failed NoLoss in 6 states. Overwrite failed NoLoss in 4 states
\* (Drain, Write, AskStart: a drain with no ask is cleared) and DrainOnlyForLiveAsk in 4 states
\* (Drain, Drain, Write, Write: the second write replaces the first). UngatedDrain failed
\* DrainOnlyForLiveAsk in 4 states. TailReturn failed InOrder in 57 states.
\* Result (round PR 2957): QueuedMessageSlot.cfg (Fix) passes in 126 states. DirectOnly fails
\* DeliveredOnce in 96 states. NoClickReturn fails NoLoss in 21 states. NoDirectReturn fails
\* NoLoss in 10 states. NoInflight fails NoLoss in 25 states. NoSlotFree fails NoLoss in 17
\* states. NoStartReturn fails NoLoss in 9 states. Overwrite fails NoLoss in 14 states.
\* StaleWrite fails DeliveredOnce in 96 states. TailReturn fails InOrder in 235 states.
\* UngatedDrain fails DrainOnlyForLiveAsk in 5 states. The base config lists every invariant.
\* Each sabotage config lists only TypeOK and its named invariant, so attribution is exact.
\* Replay on the code before the fix: ask-queued-message-slot.spec.ts. The ask resolved with the
\* second text only, and a drain with no ask was dropped by the next ask. Both leak. No false alarm.
\* Review (PR 2957): 0 covered, 3 added, 0 gap. The direct-send return, the scheduled return and
\* the stale callback extend the model for threads on this spec (discussion_r4903691495 and
\* discussion_r4903691506). The scheduler-selected shape is a gap: the model can take both returns
\* in one step, so a stale callback after a return in the same step is not reachable here. The
\* real code checks the callback identity on the same scheduled object. See
\* ask-queued-message-slot.spec.ts. The MC module move is thread discussion_r4903691498.
\* Not modeled: the message text, an abort, and the poll interval (a poll can run at any time
\* while an ask waits).
\* Code check (step 10): ask-queued-message-slot.spec.ts runs the drains, writes, clicks and ask
\* starts in every order on the real Task.
\* Cost: each run takes under 5 seconds. Agent time is not measured.
\* QueueDrainRetry.tla models the drain up to the send. This spec models the delivery of that send.

EXTENDS Naturals, Sequences

CONSTANTS MaxMsgs, MaxSlot,
          InflightGuard, SlotFreeGuard, StartReturns, ClickReturns, DirectReturns,
          StaleGuard, TailReturns, SlotWrites, TailForced, DirectForced

Ids == 1..MaxMsgs
SlotIds == (MaxMsgs + 1)..(MaxMsgs + MaxSlot)
VARIABLES queue, sched, slot, delivered, askLive, stale
vars == <<queue, sched, slot, delivered, askLive, stale>>

\* True when the sequence holds the message.
Holds(s, i) == \E k \in 1..Len(s) : s[k] = i
\* A returned message goes back to the front of the queue, before the messages behind it.
ReturnTo(m, q) == IF TailReturns \/ TailForced THEN Append(q, m) ELSE <<m>> \o q

\* The queue holds 1..n in order.
RECURSIVE UpTo(_)
UpTo(n) == IF n = 0 THEN <<>> ELSE Append(UpTo(n - 1), n)

Init == /\ queue = UpTo(MaxMsgs)
        /\ sched = <<>>
        /\ slot = <<>>
        /\ delivered = <<>>
        /\ askLive = FALSE
        /\ stale = <<>>

\* A tool drains the head of the queue. The write is scheduled for a later tick.
Drain == /\ queue # <<>>
         /\ (~InflightGuard \/ sched = <<>>)
         /\ (~SlotFreeGuard \/ slot = <<>>)
         /\ sched' = Append(sched, Head(queue))
         /\ queue' = Tail(queue)
         /\ UNCHANGED <<slot, delivered, askLive, stale>>

\* The scheduled write lands in the slot. Before the fix it replaces an unread message.
\* StaleGuard drops a write that a return already took back: the callback does nothing.
Write == /\ sched # <<>> \/ stale # <<>>
         /\ IF stale # <<>>
            THEN IF StaleGuard /\ SlotWrites
                 THEN /\ UNCHANGED <<queue, sched, slot, delivered, askLive>>
                      /\ stale' = <<>>
                 ELSE /\ slot' = <<Head(stale)>>
                      /\ sched' = sched
                      /\ stale' = <<>>
                      /\ UNCHANGED <<queue, delivered, askLive>>
            ELSE /\ slot' = <<Head(sched)>>
                 /\ sched' = Tail(sched)
                 /\ UNCHANGED <<queue, delivered, askLive, stale>>

\* The ask polls, reads the slot, and ends with that response.
Poll == /\ askLive
        /\ slot # <<>>
        /\ delivered' = Append(delivered, Head(slot))
        /\ slot' = <<>>
        /\ askLive' = FALSE
        /\ UNCHANGED <<queue, sched, stale>>

\* Returns one unread message to the queue and clears the slot it held. A scheduled
\* message counts as unread: in the code the return takes it before the slot response.
\* A direct response in the slot is not a queued message: the return leaves it to the
\* slot clear, as returnUndeliveredQueuedMessage does in the code.
ReturnUnread(guard) ==
    /\ IF sched # <<>> /\ guard
       THEN /\ queue' = ReturnTo(Head(sched), queue)
            /\ sched' = Tail(sched)
            /\ stale' = <<Head(sched)>>
            /\ UNCHANGED slot
       ELSE IF slot # <<>> /\ guard /\ Head(slot) \in Ids
            THEN /\ queue' = ReturnTo(Head(slot), queue)
                 /\ slot' = <<>>
                 /\ UNCHANGED <<sched, stale>>
            ELSE /\ UNCHANGED <<queue, sched, stale>>
                 /\ IF slot # <<>> /\ (Head(slot) \in SlotIds \/ ~guard)
                    THEN slot' = <<>>
                    ELSE UNCHANGED slot

\* An ask ends by a click.
Click == /\ askLive
         /\ askLive' = FALSE
         /\ ReturnUnread(ClickReturns)
         /\ UNCHANGED delivered

\* A new ask begins.
AskStart == /\ ~askLive
            /\ askLive' = TRUE
            /\ ReturnUnread(StartReturns)
            /\ UNCHANGED delivered

\* A direct send lands in the slot. submitUserMessage returns an unread queued message
\* first. The direct text is the oracle. Each new text takes the next id above every
\* queued id, so the model keeps queue order: direct texts stay out of the queue ids.
\* The slot holds the new id until a poll reads it, as the code resolves the ask with
\* the slot response. DirectOnly fails only DeliveredOnce: the write with no ask leaves
\* a response a later ask can read, and the stale write still returns its message.
DirectSend(m) == /\ m \in SlotIds
                 /\ ~Holds(delivered, m)
                 /\ (SlotWrites \/ askLive \/ DirectForced)
                 /\ IF DirectReturns /\ slot # <<>> /\ Head(slot) \in Ids
                    THEN queue' = ReturnTo(Head(slot), queue)
                    ELSE queue' = queue
                 /\ slot' = <<m>>
                 /\ UNCHANGED <<sched, delivered, askLive, stale>>
Next == Drain \/ Write \/ Poll \/ Click \/ AskStart \/ \E m \in SlotIds : DirectSend(m)

Spec == Init /\ [][Next]_vars

TypeOK == /\ queue \in Seq(Ids) /\ sched \in Seq(Ids) /\ slot \in Seq(Ids \cup SlotIds)
          /\ Len(slot) <= 1 /\ Len(sched) <= MaxMsgs
          /\ delivered \in Seq(Ids \cup SlotIds) /\ askLive \in BOOLEAN /\ stale \in Seq(Ids)

RECURSIVE FilterQueued(_)
FilterQueued(seq) == IF Len(seq) = 0 THEN <<>>
                     ELSE IF Head(seq) \in Ids THEN <<Head(seq)>> \o FilterQueued(Tail(seq))
                     ELSE FilterQueued(Tail(seq))
QueuedInOrder == LET f == FilterQueued(delivered)
                 IN \A k \in 1..(Len(f) - 1) : f[k] < f[k + 1]

NoLoss == \A i \in Ids : Holds(queue, i) \/ Holds(sched, i) \/ Holds(stale, i) \/ slot = <<i>> \/ Holds(delivered, i)
DeliveredOnce == \A a, b \in 1..Len(delivered) : a # b => delivered[a] # delivered[b]
InOrder == QueuedInOrder
DrainOnlyForLiveAsk == [][Drain => (slot = <<>> /\ sched = <<>>)]_vars

====
