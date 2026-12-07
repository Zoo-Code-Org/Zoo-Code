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
\* Invariants: TypeOK bounds the state. BackspaceDeletesBackward keeps a
\* Backspace press at the char before the cursor, or a no-op at index 0.
\* ForwardDeleteRemovesAfter keeps a Delete-family press at the char after
\* the cursor, or a no-op at end of line.
\* Expected: base SequenceRoute passes both. FlagForwardRoute, the
\* flags-only pattern the issue warns about, fails BackspaceDeletesBackward.
\* FlagBackwardRoute, the unfixed code, fails ForwardDeleteRemovesAfter.
\* Results (verified by TLC runs 2026-12-07, after the DelAppMode scope
\* fix): base CliKeyDelete.cfg passes with 153 distinct states. FlagForward
\* fails exactly BackspaceDeletesBackward. FlagBackward fails exactly
\* ForwardDeleteRemovesAfter (each checked by a direct TLC run that names
\* the violated invariant).
\* Code checks: input.test.ts pins the sequence families and the raw-chunk
\* forwarder ordering; the MultilineTextInput tests replay both failure
\* traces on the component. Finding: Ink 6.8 useInput blanks the input
\* argument for every delete-family key, so the issue's
\* isForwardDeleteSequence(input) call shape cannot work verbatim in the
\* component; the fix records raw chunks in a registry fed by a stdin
\* forwarder and routes by that. DelAppMode (ESC O 5~) stays outside the
\* modeled domain for the same reason; the code's classifier still
\* classifies it per the issue table, for future Ink versions only.
\* A multi-keypress stdin chunk (held-key coalescing, paste) misroutes
\* its second and later delete presses to backward, the safe direction.
\* Not modeled: printable typing, arrow moves, selection ranges, word
\* deletes, line merges, focus changes, or the render path.
\* Ratchet: 0 covered, 0 added, 0 gap (first version).
\* Cost: under one agent hour including two redesigns of the capture
\* mechanism; each TLC run takes under five seconds.

EXTENDS Naturals, Sequences

CONSTANTS Route(_)

\* The reachable press domain: only these two key families reach the sink.
BackspaceKinds == {"DelBack", "DelBackMeta", "CtrlH", "CtrlHMeta"}
ForwardKinds == {"DelXterm", "DelCtrlXterm", "DelRxvt", "DelRxvtCtrl"}
Presses == BackspaceKinds \cup ForwardKinds
Alphabet == {"a", "b"}

\* Ink 6.8 flag oracle over the press kinds.
InkDelete(k) == k \in {"DelBack", "DelBackMeta"} \cup ForwardKinds
InkBackspace(k) == k \in {"CtrlH", "CtrlHMeta"}

\* The fixed route: the raw sequence family decides the direction.
SequenceRoute(k) == IF k \in ForwardKinds THEN "forward" ELSE "backward"

\* Sabotage 1: the flags-only forward-delete pattern the issue reports.
FlagForwardRoute(k) == IF InkDelete(k) /\ ~InkBackspace(k) THEN "forward" ELSE "backward"

\* Sabotage 2: the unfixed conflated route (current code before the fix).
FlagBackwardRoute(k) == "backward"

Bufs == {<<>>} \cup UNION {[1..n -> Alphabet] : n \in {1, 2}}

RemoveAt(ss, i) == [j \in 1..(Len(ss) - 1) |-> IF j < i THEN ss[j] ELSE ss[j + 1]]

VARIABLES buf, cur, prevBuf, prevCur, lastPress, lastRoute
vars == <<buf, cur, prevBuf, prevCur, lastPress, lastRoute>>

Init ==
    /\ buf \in Bufs
    /\ cur \in 0..Len(buf)
    /\ prevBuf = buf
    /\ prevCur = cur
    /\ lastPress = ""
    /\ lastRoute = "none"

\* Apply one press of kind k with the route decision the code makes.
Apply(k, route) ==
    /\ lastPress' = k
    /\ lastRoute' = route
    /\ prevBuf' = buf
    /\ prevCur' = cur
    /\ IF route = "backward"
        THEN (IF cur > 0
            THEN buf' = RemoveAt(buf, cur) /\ cur' = cur - 1
            ELSE buf' = buf /\ cur' = cur)
        ELSE (IF route = "forward"
            THEN (IF cur < Len(buf)
                THEN buf' = RemoveAt(buf, cur + 1) /\ cur' = cur
                ELSE buf' = buf /\ cur' = cur)
            ELSE buf' = buf /\ cur' = cur)

Press(k) == Apply(k, Route(k))

Next == \E k \in Presses : Press(k)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ buf \in Bufs
    /\ cur \in 0..Len(buf)
    /\ prevBuf \in Bufs
    /\ prevCur \in 0..Len(prevBuf)
    /\ lastPress \in Presses \union {""}
    /\ lastRoute \in {"backward", "forward", "none"}

\* A Backspace press removes the char before the cursor, or nothing at 0.
BackspaceDeletesBackward ==
    lastPress \in BackspaceKinds =>
        \/ (prevCur = 0 /\ buf = prevBuf /\ cur = 0)
        \/ (cur = prevCur - 1 /\ buf = RemoveAt(prevBuf, prevCur))

\* A Delete-family press removes the char after the cursor, or nothing at
\* end of line.
ForwardDeleteRemovesAfter ==
    lastPress \in ForwardKinds =>
        \/ (prevCur = Len(prevBuf) /\ buf = prevBuf /\ cur = prevCur)
        \/ (cur = prevCur /\ buf = RemoveAt(prevBuf, prevCur + 1))

====
