---- MODULE AskResponseTargeting ----
\* Models the response slot between handleWebviewAskResponse and the consume step at the
\* end of Task.ask in src/core/task/Task.ts.
\* Source: handleWebviewAskResponse writes askResponse when a response event arrives
\* (a user click, a queue answer, an auto-approval). Sink: the consume step in ask()
\* reads askResponse and hands it to the tool callback.
\* Failure 1: a response that arrived while no ask was awaiting satisfies a later ask.
\* An orphan click between two asks (a double click, a late event) then runs the next
\* command without its own prompt (issue 998).
\* Failure 2 (human round 1, target-ts thread): a response aimed at a row that no
\* longer waits satisfies the ask that happens to be armed at processing time -- the
\* arm tag reflects processing time, not the row the user saw. The webview now sends
\* the named row ts and the handler drops a response naming another row.
\* Invariants: OnlyOwnResponse (a consumed response named its own ask's row, or was a
\* rowless host-internal arrival answered by its own ask), NoOrphanApproval (a
\* response that arrived while no ask awaited satisfies no ask), NoStaleConsumption (a
\* superseded ask consumes nothing), ArmOnlyWhileCurrent (the arm never fires for an
\* ask whose ts already moved on), ArmSlotCurrent (a superseded ask's cleanup never
\* wipes a newer ask's armed token).
\* Arm timing (human round 1, arm-timing thread): the code now arms inside the same
\* tick that writes the row -- before the state post and before the completion path's
\* save -- so an arrival during the flush or the save window carries the token and is
\* consumable. The model lets ArmAsk run before Publish; the old
\* OnlyOwnPublishedResponse invariant and its .ArmEarly sabotage are gone: the
\* save-window consumption they called a defect is the intended behavior now.
\* The model runs asks 1..MaxAsks in order, because the presenter runs tools one at a
\* time; a superseded ask may still unwind while its successor arms (the unwind race).
\* Each ask has phases: Entry (slot reset, row not yet published), Published (the row
\* reached the webview), and the terminal end. Publish models the row publication;
\* BumpTs models lastMessageTs moving past the ask AND the arm clearing that
\* supersedePendingAsk performs (human round 1 thread on the same-millisecond gap:
\* the cleared arm is the wait's second liveness source). The arm is guarded: it
\* fires only while the ask is still current. Arrive carries the row the response
\* names (Orphan for the rowless host-internal callers); the fixed handler drops an
\* arrival naming another row. The ghost keeps the truthful name, so the gate and the
\* truth cannot drift.
\* Not modeled: the queued-message drain (QueueDrainRetry.tla owns the queue; its
\* answers go through this same slot), the auto-approval timeout token, the text and
\* image payload, the orphan text requeue.
\* Result (r3): AskResponseTargeting.cfg holds. Each sabotage config fails:
\* .NoGate on OnlyOwnResponse (the ungated wait-step consume takes an entry-window
\* orphan the arm preserved; the consume lands after publication), .TagByCur on
\* OnlyOwnResponse (a tag written from the minted ask instead of the awaiting ask),
\* .ArmNoCurrentGuard on ArmOnlyWhileCurrent (an out-of-date publication re-arms a
\* superseded ask), .StaleWipe on ArmSlotCurrent, .NoTargetGate on OnlyOwnResponse
\* (a response naming another row satisfies the armed ask).
\* Code check: the sabotages match the entry-window leak that
\* src/core/task/__tests__/ask-response-targeting.spec.ts and
\* src/core/task/__tests__/Task.command-batch-approval.spec.ts replay on the real ask
\* path (each failed on the unfixed code and passes on the fixed code).
\* Review ratchet (human round 1, this round): covered 2, added 2, gap 0. Covered:
\* the arm-timing thread (the flush/save-window arrival is consumable -- the model
\* let Publish gate the arm, so the invariant and the .ArmEarly sabotage died with
\* the old design) and the same-millisecond thread (BumpTs now clears the arm, the
\* second liveness source the r9 fix pinned only in Vitest). Added: the named-row
\* gate of the target-ts thread -- Arrive names a row, the handler drops a stale
\* name, NoTargetGate is the sabotage. The orphan text requeue stays a documented
\* gap; Vitest pins it.
\* Cost: the spec run takes under 5 seconds. Agent time: about 2.5 hours for the
\* spec, the tests, and the Task.ts gate (find + fix + verify).

EXTENDS Naturals

CONSTANTS MaxAsks, Orphan, MaxArrivals

VARIABLES awaiting, pending, rtag, ghostArrival, ghostPhase, consumed, consumedPhase,
    consumedWhile, ended, begun, published, tsBumped, armedAfterBump, cur, curArmed, arrivals
vars == <<awaiting, pending, rtag, ghostArrival, ghostPhase, consumed, consumedPhase,
    consumedWhile, ended, begun, published, tsBumped, armedAfterBump, cur, curArmed, arrivals>>

TypeOK ==
    /\ awaiting \in {0} \union (1..MaxAsks)
    /\ pending \in BOOLEAN
    /\ rtag \in {Orphan} \union (1..MaxAsks)
    /\ ghostArrival \in {Orphan} \union (1..MaxAsks)
    /\ ghostPhase \in {"entry", "pub", "none"}
    /\ consumed \in [1..MaxAsks -> BOOLEAN]
    /\ consumedWhile \in [1..MaxAsks -> {Orphan} \union (1..MaxAsks)]
    /\ consumedPhase \in [1..MaxAsks -> {"entry", "pub", "none"}]
    /\ ended \in [1..MaxAsks -> BOOLEAN]
    /\ begun \in [1..MaxAsks -> BOOLEAN]
    /\ published \in [1..MaxAsks -> BOOLEAN]
    /\ tsBumped \in [1..MaxAsks -> BOOLEAN]
    /\ armedAfterBump \in BOOLEAN
    /\ cur \in {0} \union (1..MaxAsks)
    /\ curArmed \in BOOLEAN
    /\ arrivals \in 0..MaxArrivals

Init ==
    /\ awaiting = 0
    /\ pending = FALSE
    /\ rtag = Orphan
    /\ ghostArrival = Orphan
    /\ ghostPhase = "none"
    /\ consumed = [k \in 1..MaxAsks |-> FALSE]
    /\ consumedWhile = [k \in 1..MaxAsks |-> Orphan]
    /\ consumedPhase = [k \in 1..MaxAsks |-> "none"]
    /\ ended = [k \in 1..MaxAsks |-> FALSE]
    /\ begun = [k \in 1..MaxAsks |-> FALSE]
    /\ published = [k \in 1..MaxAsks |-> FALSE]
    /\ tsBumped = [k \in 1..MaxAsks |-> FALSE]
    /\ armedAfterBump = FALSE
    /\ cur = 0
    /\ curArmed = FALSE
    /\ arrivals = 0

\* ask() begins for ask k. The entry reset clears the slot. Nothing awaits yet
\* and the row is not published. Ask k may also enter while ask k-1 is
\* superseded (its ts moved on) and still winding down: ask 1's cleanup lands
\* after ask 2 can arm (the keeps-a-newer-ask's-token test).
MintAsk(k) ==
    /\ ~begun[k]
    /\ k = 1 \/ (k > 1 /\ (ended[k - 1] \/ (tsBumped[k - 1] /\ cur = k - 1)))
    /\ begun' = [begun EXCEPT ![k] = TRUE]
    /\ cur' = k
    /\ curArmed' = FALSE
    /\ pending' = FALSE
    /\ rtag' = Orphan
    /\ ghostArrival' = Orphan
    /\ ghostPhase' = "none"
    /\ published' = [published EXCEPT ![k] = FALSE]
    /\ tsBumped' = [tsBumped EXCEPT ![k] = FALSE]
    /\ armedAfterBump' = FALSE
    /\ UNCHANGED <<awaiting, consumed, consumedPhase, consumedWhile, ended, arrivals>>

\* The ask row's publication completes: the row reached the webview. The arm is
\* no longer bound to this point (human round 1): it fires at the row write.
Publish(k) ==
    /\ cur = k
    /\ ~published[k]
    /\ published' = [published EXCEPT ![k] = TRUE]
    /\ UNCHANGED <<awaiting, pending, rtag, ghostArrival, ghostPhase, consumed,
        consumedPhase, consumedWhile, ended, begun, tsBumped, armedAfterBump, curArmed, cur, arrivals>>

\* lastMessageTs moves past ask k while it still runs: supersedePendingAsk, or
\* another flow publishing a row. The ask's wait will exit as superseded. The
\* action also clears the ask's arm and row name, as supersedePendingAsk does:
\* the cleared arm is the wait's second liveness source when the Date.now write
\* lands on the same millisecond (issue 998 review r9, human round 1).
BumpTs(k) ==
    /\ cur = k
    /\ ~ended[k]
    /\ tsBumped' = [tsBumped EXCEPT ![k] = TRUE]
    /\ awaiting' = IF awaiting = k THEN 0 ELSE awaiting
    /\ curArmed' = FALSE
    /\ UNCHANGED <<pending, rtag, ghostArrival, ghostPhase, consumed,
        consumedPhase, consumedWhile, ended, begun, published, armedAfterBump, cur, arrivals>>

\* ask() arms its wait in the same tick that writes the ask row -- before the
\* row publishes -- and only while the ask is still current (human round 1).
\* The arm preserves the slot: the real wait reads the slot it finds, so
\* whatever the entry window left there stays (review 6093228862). The wait
\* step does the rejecting -- Consume requires this ask's own tag, so an
\* orphan present at the first wait poll satisfies nothing.
\* Arming never manufactures a response: an empty slot stays empty.
ArmAsk(k) ==
    /\ cur = k
    /\ ~tsBumped[k]
    /\ armedAfterBump' = FALSE
    /\ awaiting' = k
    /\ curArmed' = TRUE
    /\ UNCHANGED <<pending, rtag, ghostArrival, ghostPhase, consumed, consumedPhase,
        consumedWhile, ended, begun, published, tsBumped, cur, arrivals>>

\* A response event arrives at any time, naming the row the user answered (j;
\* Orphan for the rowless queue-drain and auto-approval callers). The fixed
\* handler drops an arrival that names another row than the one that waits
\* (human round 1, target-ts thread); a rowless or matching arrival is stored
\* and tagged with the ask that awaits now (Orphan when none awaits). The ghost
\* records the truthful name plus the ask's phase, so a stale name or an
\* entry-window tag stays detectable at consume time.
Arrive(j) ==
    /\ arrivals < MaxArrivals
    /\ arrivals' = arrivals + 1
    /\ IF (j # Orphan /\ j # awaiting)
        THEN \* Stale name: stored, then dropped -- the slot ends empty.
            /\ pending' = FALSE
            /\ rtag' = Orphan
            /\ ghostArrival' = j
            /\ ghostPhase' = "none"
        ELSE /\ pending' = TRUE
            /\ rtag' = (IF awaiting > 0 THEN awaiting ELSE Orphan)
            /\ ghostArrival' = (IF j > 0 THEN j ELSE rtag')
            /\ ghostPhase' = (IF awaiting > 0
                THEN (IF published[awaiting] THEN "pub" ELSE "entry")
                ELSE "none")
    /\ UNCHANGED <<awaiting, consumed, consumedPhase, consumedWhile, ended, begun,
        published, tsBumped, armedAfterBump, curArmed, cur>>

\* The consume step, inside the armed wait: the ask reads the slot only while
\* its own wait is live (awaiting = k). The ownership gate: only a response
\* tagged with this ask's token may satisfy it, and only while the ask is
\* still current (a superseded ask exits as superseded, never by consuming).
\* The ghost stores the arrival truth for the invariants. Consuming ends the
\* ask: the arm clears with the active ask, and the next ask may enter.
Consume(k) ==
    /\ cur = k
    /\ awaiting = k
    /\ ~ended[k]
    /\ ~tsBumped[k]
    /\ pending
    /\ rtag = k
    /\ consumed' = [consumed EXCEPT ![k] = TRUE]
    /\ consumedWhile' = [consumedWhile EXCEPT ![k] = ghostArrival]
    /\ consumedPhase' = [consumedPhase EXCEPT ![k] = ghostPhase]
    /\ ended' = [ended EXCEPT ![k] = TRUE]
    /\ pending' = FALSE
    /\ rtag' = Orphan
    /\ ghostArrival' = Orphan
    /\ ghostPhase' = "none"
    /\ awaiting' = 0
    /\ cur' = 0
    /\ UNCHANGED <<begun, published, tsBumped, armedAfterBump, curArmed, arrivals>>

\* The ask ends without consuming (superseded, abort, or the user rejected).
\* The active ask clears too, so the next ask can enter.
EndNoConsume(k) ==
    /\ cur = k
    /\ ended' = [ended EXCEPT ![k] = TRUE]
    /\ awaiting' = 0
    /\ cur' = 0
    /\ UNCHANGED <<pending, rtag, ghostArrival, ghostPhase, consumed, consumedPhase,
        consumedWhile, begun, published, tsBumped, armedAfterBump, curArmed, arrivals>>

\* A superseded ask's cleanup lands after its wait exited: cur has moved to
\* the successor that raced in over the bump. The cleanup clears only this
\* ask's own arm and own-tagged response; a newer ask's armed token survives
\* it (the keeps-a-newer-ask's-token test).
StaleCleanup(k) ==
    /\ cur # k
    /\ tsBumped[k]
    /\ ~ended[k]
    /\ ended' = [ended EXCEPT ![k] = TRUE]
    /\ awaiting' = IF awaiting = k THEN 0 ELSE awaiting
    /\ pending' = IF pending /\ rtag = k THEN FALSE ELSE pending
    /\ rtag' = IF pending /\ rtag = k THEN Orphan ELSE rtag
    /\ ghostArrival' = IF pending /\ rtag = k THEN Orphan ELSE ghostArrival
    /\ ghostPhase' = IF pending /\ rtag = k THEN "none" ELSE ghostPhase
    /\ UNCHANGED <<consumed, consumedPhase, consumedWhile, begun, published,
        tsBumped, armedAfterBump, curArmed, cur, arrivals>>

Next ==
    \/ \E k \in 1..MaxAsks : MintAsk(k)
    \/ \E k \in 1..MaxAsks : Publish(k)
    \/ \E k \in 1..MaxAsks : BumpTs(k)
    \/ \E k \in 1..MaxAsks : ArmAsk(k)
    \/ \E j \in {Orphan} \union (1..MaxAsks) : Arrive(j)
    \/ \E k \in 1..MaxAsks : Consume(k)
    \/ \E k \in 1..MaxAsks : EndNoConsume(k)
    \/ \E k \in 1..MaxAsks : StaleCleanup(k)

Spec == Init /\ [][Next]_vars

\* A consumed response was aimed at its own ask's row (or was a rowless
\* host-internal arrival, whose ghost reduces to the awaiting ask's tag).
OnlyOwnResponse ==
    \A k \in 1..MaxAsks : consumed[k] => consumedWhile[k] = k

\* A response that arrived while no ask awaited satisfies no ask at all.
NoOrphanApproval ==
    \A k \in 1..MaxAsks : consumed[k] => consumedWhile[k] # Orphan

\* An ask whose ts moved on consumes nothing: its wait exits as superseded.
NoStaleConsumption ==
    \A k \in 1..MaxAsks : tsBumped[k] => ~consumed[k]

\* The arm is monotonic: it never fires for an ask whose ts already moved on,
\* so an out-of-date publication cannot take the arm slot (issue 998 review r3).
ArmOnlyWhileCurrent == armedAfterBump = FALSE

\* Once the current ask armed, the arm slot holds it: a superseded ask's late
\* cleanup must not wipe a newer ask's armed token (issue 998 review
\* 6084536709).
ArmSlotCurrent == (cur > 0 /\ curArmed) => awaiting = cur
====
