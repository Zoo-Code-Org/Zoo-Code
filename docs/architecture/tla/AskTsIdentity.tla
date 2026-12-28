---- MODULE AskTsIdentity ----
\* Models the timestamp source of Task#ask, Task#say and Task#supersedePendingAsk.
\* Sink: the superseded check in Task#ask. It compares lastMessageTs with the askTs of one ask.
\* Source: each fresh ask row, each fresh say row and each supersede step allocates one ts.
\* hires is the allocation watermark. lastTs is the sink watermark.
\* Failure 1: two asks share one askTs, so the older ask does not exit as superseded.
\* Failure 2: a newer interactive write leaves lastTs equal to the askTs of an older pending ask.
\* Failure 3: a new row reuses the ts of a restored row. Lookup by ts then finds the wrong row.
\* Failure 4: an edit removes the chat row but keeps its API turn.
\* Invariants: AskTsUnique, AllocationsUnique, AboveRestoredFloor.
\* NoStaleCurrent, CurrentReadsCurrent, EditRemovesApiTurn.
\* Property: LastMonotone. lastTs never falls. NoStaleCurrent checks the sink.
\* Expected before the run: the base config passes. Plain fails AskTsUnique.
\* AskOnlyGuard fails AllocationsUnique. NoGuardSupersede fails AllocationsUnique.
\* NoSeed fails AboveRestoredFloor.
\* OldBoundary fails EditRemovesApiTurn. The base run checks the fixed boundary.
\* Result: AskTsIdentity.cfg passes with 1385 distinct states.
\* NonInteractiveSay is in the model. The base config checks it.
\* AskTsIdentity.Plain.cfg fails AskTsUnique. It shows two asks with one askTs.
\* AskTsIdentity.AskOnlyGuard.cfg fails AllocationsUnique. A say reuses an ask ts.
\* AskTsIdentity.NoGuardSupersede.cfg fails AllocationsUnique. A supersede step reuses an ask ts.
\* AskTsIdentity.NoSeed.cfg fails AboveRestoredFloor. A resumed task reuses a restored ts.
\* AskTsIdentity.OldBoundary.cfg fails EditRemovesApiTurn. It keeps the edited turn.
\* hiredWatermark: a non-interactive say allocates from hires and leaves lastTs alone.
\* The model holds NonInteractiveSay. It checks that the allocation stays unique.
\* Null result: the model adds no new failure. The defect is the missing guard in the source.
\* Replay: Plain gives the real-code trace. Two asks in one millisecond share one askTs.
\* The unit test replays that trace on Task#ask and sees one shared ts before the fix.
\* The rewind replay: an old save keeps its turn. A fresh save drops it.
\* Review ratchet: covered 0, added 4, gap 0. PR 2940 round 1.
\* Added: clock domain to MC, hydration seed, partial test, edit boundary.
\* Cost: SmallClocks is {1, 2, 3}. MaxAllocs is 3. The base config has 1385 states.

EXTENDS Naturals, Sequences

VARIABLES lastTs, hires, floor, allocs, now, nAsks, tsOf, writeOf, w, pending
vars == <<lastTs, hires, floor, allocs, now, nAsks, tsOf, writeOf, w, pending>>

\* Clocks is the wall clock domain. The MC module sets its values.
\* Each read returns one value from it.
\* The clock can stay equal across reads. It cannot go back.
CONSTANT Clocks

\* FloorDomain is the set of restored floors. The MC module sets it per config.
\* The base config sets FloorDomain to {0} \cup Clocks. Zero marks a fresh task.
FloorDomain == {}

\* NextTs is the fixed guard. It reads the wall clock once per allocation.
\* It returns a value after the last allocation. The value is max(now, hires + 1).
\* SayNextTs and SupersedeNextTs name the guard at each writer. The MC module overrides them.
NextTs == IF now > hires THEN now ELSE hires + 1
SayNextTs == NextTs
SupersedeNextTs == NextTs
\* SeedLastTs sets the watermark at a resumed task. The MC module can override it.
\* A resumed task seeds hires from the floor.
SeedLastTs(f) == f

InitFresh ==
    /\ floor = 0
    /\ lastTs = 0
    /\ hires = 0
    /\ allocs = <<>>
    /\ now \in Clocks
    /\ nAsks = 0
    /\ tsOf = [k \in {} |-> 0]
    /\ writeOf = [k \in {} |-> 0]
    /\ w = 0
    /\ pending = {}

\* A resumed task starts with restored rows. floor is the largest restored ts.
\* The model holds no restored row. floor alone carries the resume condition.
InitResumed ==
    /\ floor \in FloorDomain
    /\ lastTs = SeedLastTs(floor)
    /\ hires = SeedLastTs(floor)
    /\ allocs = <<>>
    /\ now \in Clocks
    /\ nAsks = 0
    /\ tsOf = [k \in {} |-> 0]
    /\ writeOf = [k \in {} |-> 0]
    /\ w = 0
    /\ pending = {}

Init == InitFresh \/ InitResumed

\* FreshAsk models one fresh ask row. It allocates one ts and records the ask.
FreshAsk ==
    /\ LET t == NextTs IN
        /\ hires' = t
        /\ lastTs' = t
        /\ allocs' = Append(allocs, t)
        /\ nAsks' = nAsks + 1
        /\ tsOf' = [k \in DOMAIN tsOf \cup {nAsks + 1}
                     |-> IF k = nAsks + 1 THEN t ELSE tsOf[k]]
        /\ writeOf' = [k \in DOMAIN writeOf \cup {nAsks + 1}
                        |-> IF k = nAsks + 1 THEN w + 1 ELSE writeOf[k]]
        /\ w' = w + 1
        /\ pending' = pending \cup {nAsks + 1}
        /\ UNCHANGED <<floor, now>>

\* FreshSay models one fresh interactive say row. It allocates one ts. It starts no ask.
FreshSay ==
    /\ LET t == SayNextTs IN
        /\ hires' = t
        /\ lastTs' = t
        /\ allocs' = Append(allocs, t)
        /\ w' = w + 1
        /\ UNCHANGED <<floor, now, nAsks, tsOf, writeOf, pending>>

\* NonInteractiveSay models one fresh non-interactive say row.
\* It allocates one ts from hires. It leaves lastTs alone. It starts no ask.
NonInteractiveSay ==
    /\ LET t == SayNextTs IN
        /\ hires' = t
        /\ allocs' = Append(allocs, t)
        /\ UNCHANGED <<lastTs, floor, now, nAsks, tsOf, writeOf, w, pending>>

\* Supersede models supersedePendingAsk. It allocates one ts. It adds no row.
Supersede ==
    /\ LET t == SupersedeNextTs IN
        /\ hires' = t
        /\ lastTs' = t
        /\ allocs' = Append(allocs, t)
        /\ w' = w + 1
        /\ UNCHANGED <<floor, now, nAsks, tsOf, writeOf, pending>>

\* ExitSuperseded models the superseded exit. The sink guard needs lastTs not equal to the askTs.
ExitSuperseded ==
    \E k \in pending:
        /\ lastTs # tsOf[k]
        /\ pending' = pending \ {k}
        /\ UNCHANGED <<lastTs, hires, floor, allocs, now, nAsks, tsOf, writeOf, w>>

\* ExitAnswered models the normal exit. The sink guard needs lastTs equal to the askTs.
ExitAnswered ==
    \E k \in pending:
        /\ lastTs = tsOf[k]
        /\ pending' = pending \ {k}
        /\ UNCHANGED <<lastTs, hires, floor, allocs, now, nAsks, tsOf, writeOf, w>>

\* Tick models one clock read. The clock can stay equal. The clock cannot go back.
Tick ==
    /\ \E c \in Clocks: c > now
    /\ now' \in {c \in Clocks: c > now}
    /\ UNCHANGED <<lastTs, hires, floor, allocs, nAsks, tsOf, writeOf, w, pending>>

Next ==
    \/ FreshAsk
    \/ FreshSay
    \/ NonInteractiveSay
    \/ Supersede
    \/ ExitSuperseded
    \/ ExitAnswered
    \/ Tick

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ lastTs \in Nat
    /\ hires \in Nat
    /\ floor \in Nat
    /\ now \in Clocks
    /\ nAsks \in Nat
    /\ w \in Nat
    /\ pending \subseteq 1..nAsks
    /\ \A k \in 1..nAsks: tsOf[k] \in Nat /\ writeOf[k] \in Nat

\* Failure 1: no two asks share one askTs.
AskTsUnique ==
    \A i, j \in 1..nAsks: i # j => tsOf[i] # tsOf[j]

\* Failure 3, first half: no two allocations share one ts.
AllocationsUnique ==
    \A i, j \in 1..Len(allocs): i # j => allocs[i] # allocs[j]

\* AboveRestoredFloor: each new allocation stands after the restored floor.
\* A resumed task seeds hires at the floor. A fresh task has floor zero.
\* The guard writes a value after the floor in each resumed trace.
\* Each sabotage config checks one invariant. It sets FloorDomain to one value.
\* The base config checks each invariant. It sets FloorDomain to fresh and resumed values.
\* floor = 0 means no restored rows. A value in Clocks means a resumed task.
AboveRestoredFloor ==
    \A i \in 1..Len(allocs): floor = 0 \/ allocs[i] > floor

\* Failures 1 and 2 at the sink: a later interactive write must supersede each older pending ask.
\* The sink reads lastTs only. A later interactive write with the same ts leaves the old ask current.
\* A non-interactive say does not count as a later write. It leaves lastTs alone.
NoStaleCurrent ==
    \A k \in pending: writeOf[k] < w => lastTs # tsOf[k]

\* CurrentReadsCurrent: the newest interactive write is an ask, so that ask reads as current.
\* A say or a supersede write at the newest position starts no ask. The guard is vacuous then.
CurrentReadsCurrent ==
    \A k \in pending: writeOf[k] = w => lastTs = tsOf[k]

\* The guard makes lastTs rise at each interactive allocation. It never falls.
LastMonotone == [][lastTs' >= lastTs]_vars


\* RewindCheck is a static boundary check. It models no rewind action.
\* keepsTurn is the boundary predicate. The MC module overrides it.
\* The base run uses the fixed predicate. The old run uses the raw tick.
\* chatTs is the chat row ts. apiTs is the API turn ts.
keepsTurn(chatTs, apiTs) == apiTs < chatTs /\ \E c \in Clocks: apiTs = c
\* EditRemovesApiTurn: the boundary drops the edited turn value.
\* The edited turn takes the chat row value in a fresh save.
\* The fixed boundary drops it. The old boundary can keep it.
\* The guard needs one chat row. It keeps vacuous runs clear.
\* The guard is static. The unit tests check the live rewind path.
EditRemovesApiTurn ==
    Len(allocs) >= 1 => (\A chatTs \in Clocks: ~keepsTurn(chatTs, chatTs))

====
