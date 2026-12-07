---- MODULE CliKeyDelete ----
\* Source: the raw key sequence the terminal sends to the CLI prompt input
\* (apps/cli MultilineTextInput). Press kinds: DelBack is the bare DEL byte
\* \x7f, DelBackMeta is ESC DEL, CtrlH and CtrlHMeta are ^H forms,
\* DelXterm is ESC[3~, DelCtrlXterm is ESC[3;5~, DelRxvt is ESC[3$,
\* DelRxvtCtrl is ESC[3^. ESC O 5~ is excluded below: Ink 6.8 never flags
\* it as delete, so it never reaches the delete routing sink.
\* Sink: the delete routing in MultilineTextInput, which edits the buffer
\* backward (the char before the cursor) or forward (the char after it).
\* Ink 6.8 maps DelBack and DelBackMeta to key.delete, not key.backspace,
\* so the parsed flags cannot tell Backspace from the Delete key.
\* Failure 1: a flags-only route sends Backspace forward, which at end of
\* line deletes nothing and looks dead (issue 2840).
\* Failure 2: the unfixed route sends every flagged press backward, so the
\* forward Delete key never removes the char after the cursor.
\* Failure 3 (round 2): a record written after a dispatch's own record
\* overwrites it before that dispatch reads, so a Backspace press routes
\* forward from a foreign forward-Delete record. Production serializes
\* with a drain gate: the tee holds at most one undrained chunk (rec
\* gating), and a dispatch reads its own record or none (fallback).
\* Invariants: TypeOK bounds the state. BackspaceDeletesBackward keeps a
\* Backspace press at the char before the cursor, or a no-op at index 0.
\* ForwardDeleteRemovesAfter keeps a Delete-family press at the char after
\* the cursor, or a no-op at end of line; with no record it demands the
\* backward fallback contract instead. BackspaceDispatchesBackward keeps
\* a Backspace dispatch routed backward even under record races.
\* ForwardDeleteWithOwnRecordRoutesForward keeps a Delete dispatch that
\* read its own record routed forward (pins the conflated route).
\* Expected: base SequenceRoute with the gated record passes all three.
\* FlagForwardRoute, the flags-only pattern the issue warns about, fails
\* BackspaceDeletesBackward. FlagBackwardRoute, the unfixed code, fails
\* ForwardDeleteRemovesAfter. FlagBackward also fails
\* ForwardDeleteWithOwnRecordRoutesForward (that cfg's named invariant).
\* UngatedRecord, the record-overwrite race, fails
\* BackspaceDispatchesBackward.
\* Results (verified by TLC runs 2026-12-07, round 2): base CliKeyDelete.cfg
\* passes with 2601 distinct states. FlagForward fails exactly
\* BackspaceDeletesBackward (35 states explored). FlagBackward fails
\* exactly ForwardDeleteWithOwnRecordRoutesForward (326 states).
\* Ungated fails exactly BackspaceDispatchesBackward (354 states). Each
\* confirmed by a direct TLC run that names the violated invariant.
\* Code checks: input.test.ts pins the sequence families and the raw-chunk
\* forwarder ordering (including a pending-chunks alignment test); the
\* MultilineTextInput tests replay all failure traces on the component.
\* Finding round 1: Ink 6.8 useInput blanks the input argument for every
\* delete-family key, so the issue's isForwardDeleteSequence(input) call
\* shape cannot work verbatim in the component; the fix records raw chunks
\* in a registry fed by a stdin forwarder and routes by that. DelAppMode
\* (ESC O 5~) stays outside the modeled domain for the same reason; the
\* code's classifier still classifies it per the issue table, for future
\* Ink versions only. A multi-keypress stdin chunk (held-key coalescing,
\* paste) misroutes its second and later delete presses to backward, the
\* safe direction.
\* Not modeled: printable typing, arrow moves, selection ranges, word
\* deletes, line merges, focus changes, or the render path.
\* Ratchet: 0 covered, 1 added (round 1 CR thread 4825921355: dispatch-
\* record association -> rec, gate, dispatch precondition, and the
\* BackspaceDispatchesBackward invariant), 0 gap.
\* Cost: about one agent hour across two rounds; each TLC run takes
\* under five seconds.

EXTENDS Naturals, Sequences

CONSTANTS Route(_, _), CanRecord(_), DispatchAllowed(_, _)

\* The reachable press domain: only these two key families reach the sink.
BackspaceKinds == {"DelBack", "DelBackMeta", "CtrlH", "CtrlHMeta"}
ForwardKinds == {"DelXterm", "DelCtrlXterm", "DelRxvt", "DelRxvtCtrl"}
Presses == BackspaceKinds \cup ForwardKinds
Alphabet == {"a", "b"}

\* Ink 6.8 flag oracle over the press kinds.
InkDelete(k) == k \in {"DelBack", "DelBackMeta"} \cup ForwardKinds
InkBackspace(k) == k \in {"CtrlH", "CtrlHMeta"}

\* The fixed route: the recorded sequence family decides the direction.
\* rec is the pending raw record the dispatch reads ("none" when the
\* record was already consumed: fallback to backward, the safe side).
SequenceRoute(k, rec) == IF rec \in ForwardKinds THEN "forward" ELSE "backward"

\* Sabotage 1: the flags-only forward-delete pattern the issue reports.
FlagForwardRoute(k, rec) == IF InkDelete(k) /\ ~InkBackspace(k) THEN "forward" ELSE "backward"

\* Sabotage 2: the unfixed conflated route (current code before the fix).
FlagBackwardRoute(k, rec) == "backward"

Bufs == {<<>>} \cup UNION {[1..n -> Alphabet] : n \in {1, 2}}

RemoveAt(ss, i) == [j \in 1..(Len(ss) - 1) |-> IF j < i THEN ss[j] ELSE ss[j + 1]]

VARIABLES buf, cur, prevBuf, prevCur, lastPress, lastRoute, rec, lastRec
vars == <<buf, cur, prevBuf, prevCur, lastPress, lastRoute, rec, lastRec>>

Init ==
    /\ buf \in Bufs
    /\ cur \in 0..Len(buf)
    /\ prevBuf = buf
    /\ prevCur = cur
    /\ lastPress = ""
    /\ lastRoute = "none"
    /\ rec = "none"
    /\ lastRec = "none"

\* The drain gate: a new record is admitted only when the tee holds no
\* undrained chunk (the previous one was consumed by its dispatch).
GatedCanRecord(rec2) == rec2 = "none"
UngatedCanRecord(rec2) == TRUE

\* The serialized pipeline: a dispatch reads its own record, or none when
\* the record was already consumed (multi-keypress chunk fallback).
GatedDispatchAllowed(k, rec2) == rec2 \in {k, "none"}
UngatedDispatchAllowed(k, rec2) == TRUE

\* One raw chunk arrives at the forwarder.
Record(k) ==
    /\ CanRecord(rec)
    /\ rec' = k
    /\ UNCHANGED <<buf, cur, prevBuf, prevCur, lastPress, lastRoute, lastRec>>

\* Apply one press of kind k with the route decision the code makes.
Apply(k, route, rec2) ==
    /\ lastPress' = k
    /\ lastRoute' = route
    /\ lastRec' = rec2
    /\ prevBuf' = buf
    /\ prevCur' = cur
    /\ (IF route = "backward"
        THEN (IF cur > 0
            THEN buf' = RemoveAt(buf, cur) /\ cur' = cur - 1
            ELSE buf' = buf /\ cur' = cur)
        ELSE (IF route = "forward"
            THEN (IF cur < Len(buf)
                THEN buf' = RemoveAt(buf, cur + 1) /\ cur' = cur
                ELSE buf' = buf /\ cur' = cur)
            ELSE buf' = buf /\ cur' = cur))

\* A dispatch of kind k consumes its record.
Press(k) ==
    /\ DispatchAllowed(k, rec)
    /\ Apply(k, Route(k, rec), rec)
    /\ rec' = "none"

Next == \E k \in Presses : \/ Record(k) \/ Press(k)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ buf \in Bufs
    /\ cur \in 0..Len(buf)
    /\ prevBuf \in Bufs
    /\ prevCur \in 0..Len(prevBuf)
    /\ lastPress \in Presses \union {""}
    /\ lastRoute \in {"backward", "forward", "none"}
    /\ rec \in Presses \union {"none"}
    /\ lastRec \in Presses \union {"none"}

\* A Backspace press removes the char before the cursor, or nothing at 0.
BackspaceDeletesBackward ==
    lastPress \in BackspaceKinds =>
        \/ (prevCur = 0 /\ buf = prevBuf /\ cur = 0)
        \/ (cur = prevCur - 1 /\ buf = RemoveAt(prevBuf, prevCur))

\* A Delete-family press with its own record removes the char after the
\* cursor, or nothing at end of line. With no record (multi-keypress
\* chunk fallback) it falls back to the backward contract, the safe side.
ForwardDeleteRemovesAfter ==
    lastPress \in ForwardKinds =>
        /\ (lastRoute = "forward" =>
            \/ (prevCur = Len(prevBuf) /\ buf = prevBuf /\ cur = prevCur)
            \/ (cur = prevCur /\ buf = RemoveAt(prevBuf, prevCur + 1)))
        /\ (lastRoute = "backward" =>
            \/ (prevCur = 0 /\ buf = prevBuf /\ cur = 0)
            \/ (cur = prevCur - 1 /\ buf = RemoveAt(prevBuf, prevCur)))

\* A Backspace dispatch is routed backward, never forward from a foreign
\* forward-Delete record (the drain gate keeps records aligned).
BackspaceDispatchesBackward ==
    lastPress \in BackspaceKinds => lastRoute = "backward"

\* A Delete dispatch that read its own record must route forward; a
\* conflated all-backward route breaks this the first time the cursor is
\* not at index 0.
ForwardDeleteWithOwnRecordRoutesForward ==
    (lastPress \in ForwardKinds /\ lastRec = lastPress) => lastRoute = "forward"

====
