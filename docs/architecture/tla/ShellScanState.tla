---- MODULE ShellScanState ----
\* Source: scanShellSyntax, skipHeredoc and walkBodyPayloads in the shell scanner.
\* Sink: the ScanOutcome object. parseCommand reads the outcome.
\* Failure 1: a closer pops a frame that the shell reads as content.
\* Failure 2: a close emits one payload two times, or loses one payload.
\* Failure 3: deep nesting passes the scan without the fail-closed error.
\* Invariant RuleAgreement: each walk action equals the fixed rule action.
\* Invariant PayloadsAgree: emit flags agree. The emitted total equals the fixed total.
\* Invariant DepthFailClosed: max depth above Cap gives the error flag.
\* Invariant UnclosedFailsClosed: a stack at end gives the error flag.
\* The walk uses the Action constant. The fixed rule is FixedAction.
\* PopAny lets each closer pop each top frame. IgnoreGroup skips group depth.
\* EmitNested emits at each close. NoDepthCap uses a weaker error rule.
\* PayDouble doubles top-level sub payloads. Emit flags do not change.
\* Expect before run: base holds. Each variant fails the named invariant.
\* Result: base holds in 9362 states (MaxLen 4). PopAny, IgnoreGroup, EmitNested, NoDepthCap and PayDouble each fail the named invariant.
\* Count check: a sub close inside a param adds value 1 to the param count.
\* The param close then emits that count. Input P S ) } shows the transfer.
\* Cost: TLC runs in under 1 minute per config on this box.
\* Finding: null result. The unfold-first spec found no new rule defect.
\* Not modeled: escape pairs. CR line rules. Heredoc body search.
\* Not modeled: quote kind splits. Atom bytes change no state.
\* Review ratchet: 0 covered, 3 added, 0 gap. PR #2939 round 1.
\* Added: Cap and MaxG stay constants. The MC module sets the values.
\* Added: st3 gives a sub count to a parent param frame. PR #2939, line 80 thread.
\* Added: PayloadsAgree reads the emitted total. PR #2939, line 120 thread.
\* The cap value 1 models the rule shape. The code cap is 64.
\* Run: TLA_JAR=<jar> ./check.sh ShellScanState

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Inputs, Action(_, _, _), ErrOf(_, _), Cap, MaxG, PayOf(_)

VARIABLES inp, res

Alphabet == {"S", "P", "Q", "B", "(", ")", "}", "a"}

KindOf(b) == CASE b = "S" -> "sub"
               [] b = "P" -> "param"
               [] b = "Q" -> "quote"
               [] OTHER -> "backtick"

PayloadValue(f) == IF f[1] = "sub" THEN 1
                  ELSE IF f[1] = "param" THEN f[3]
                  ELSE 0

\* The walk reads PayOf. The fixed rule reads PayloadValue.
PayFixed(f) == PayloadValue(f)

MaxN(x, y) == IF x >= y THEN x ELSE y

\* The fixed rule. Result: <<action, emit>> for top kind, byte and group depth.
FixedAction(k, b, g) ==
  IF k = "quote" THEN
    IF b = "Q" THEN <<"pop", "topOnly">> ELSE <<"none", "never">>
  ELSE IF k = "backtick" THEN
    IF b = "B" THEN <<"pop", "topOnly">> ELSE <<"none", "never">>
  ELSE IF b = "S" \/ b = "P" \/ b = "Q" \/ b = "B" THEN <<"open", "never">>
  ELSE IF b = "(" THEN
    IF k = "sub" /\ g < MaxG THEN <<"groupUp", "never">> ELSE <<"none", "never">>
  ELSE IF b = ")" THEN
    IF k = "sub" /\ g > 0 THEN <<"groupDown", "never">>
    ELSE IF k = "sub" THEN <<"pop", "topOnly">>
    ELSE <<"none", "never">>
  ELSE IF b = "}" THEN
    IF k = "param" THEN <<"pop", "topOnly">> ELSE <<"none", "never">>
  ELSE <<"none", "never">>

ErrFixed(st, mx) == Len(st) > 0 \/ mx > Cap

RECURSIVE Fold(_, _, _, _, _, _)
Fold(s, i, st, em, mx, tr) ==
  IF i > Len(s) THEN [stack |-> st, emitted |-> em, maxd |-> mx, trace |-> tr]
  ELSE LET k == IF Len(st) = 0 THEN "none" ELSE st[Len(st)][1]
           g == IF Len(st) = 0 THEN 0 ELSE st[Len(st)][2]
           b == s[i]
           a == Action(k, b, g)
           tr2 == Append(tr, <<k, b, g, a[1], a[2]>>)
       IN CASE a[1] = "open" ->
            Fold(s, i + 1, Append(st, <<KindOf(b), 0, 0>>), em,
                 MaxN(mx, Len(st) + 1), tr2)
          [] a[1] = "pop" /\ Len(st) > 0 ->
            LET popped == st[Len(st)]
                st2 == SubSeq(st, 1, Len(st) - 1)
                em2 == em + (IF a[2] = "always" \/ (a[2] = "topOnly" /\ Len(st2) = 0)
                             THEN PayOf(popped) ELSE 0)
                st3 == IF Len(st2) > 0 /\ st2[Len(st2)][1] = "param" /\ popped[1] /= "quote" /\ popped[1] /= "backtick" /\ a[2] /= "never"
                       THEN Append(SubSeq(st2, 1, Len(st2) - 1),
                                   <<st2[Len(st2)][1], st2[Len(st2)][2],
                                     st2[Len(st2)][3] + PayloadValue(popped)>>)
                       ELSE st2
            IN Fold(s, i + 1, st3, em2, mx, tr2)
          [] a[1] = "groupUp" /\ Len(st) > 0 ->
            Fold(s, i + 1,
                 Append(SubSeq(st, 1, Len(st) - 1), <<k, g + 1, st[Len(st)][3]>>),
                 em, mx, tr2)
          [] a[1] = "groupDown" /\ Len(st) > 0 ->
            Fold(s, i + 1,
                 Append(SubSeq(st, 1, Len(st) - 1), <<k, g - 1, st[Len(st)][3]>>),
                 em, mx, tr2)
          [] OTHER -> Fold(s, i + 1, st, em, mx, tr2)

TypeOK == inp \in Inputs

Init == inp \in Inputs /\ res = [decided |-> FALSE, stack |-> <<>>, emitted |-> 0, maxd |-> 0, trace |-> <<>>, err |-> FALSE]

Decide ==
  /\ res.decided = FALSE
  /\ UNCHANGED inp
  /\ LET w == Fold(inp, 1, <<>>, 0, 0, <<>>)
     IN res' = [decided |-> TRUE, stack |-> w.stack, emitted |-> w.emitted, maxd |-> w.maxd,
                trace |-> w.trace, err |-> ErrOf(w.stack, w.maxd)]

Next == Decide
Spec == Init /\ [][Next]_<<inp, res>>

RECURSIVE traceAgrees(_)
traceAgrees(j) ==
  j > Len(res.trace) \/ (res.trace[j][4] = FixedAction(res.trace[j][1], res.trace[j][2], res.trace[j][3])[1] /\ traceAgrees(j + 1))

RECURSIVE emitAgrees(_)
emitAgrees(j) ==
  j > Len(res.trace) \/ (res.trace[j][5] = FixedAction(res.trace[j][1], res.trace[j][2], res.trace[j][3])[2] /\ emitAgrees(j + 1))

RuleAgreement == res.decided => traceAgrees(1)

RECURSIVE fixedTotal(_, _, _, _)
fixedTotal(s, i, st, em) ==
  IF i > Len(s) THEN em
  ELSE LET k == IF Len(st) = 0 THEN "none" ELSE st[Len(st)][1]
           g == IF Len(st) = 0 THEN 0 ELSE st[Len(st)][2]
           b == s[i]
           a == FixedAction(k, b, g)
       IN CASE a[1] = "open" ->
            fixedTotal(s, i + 1, Append(st, <<KindOf(b), 0, 0>>), em)
          [] a[1] = "pop" /\ Len(st) > 0 ->
            LET popped == st[Len(st)]
                st2 == SubSeq(st, 1, Len(st) - 1)
                em2 == em + (IF a[2] = "always" \/ (a[2] = "topOnly" /\ Len(st2) = 0)
                             THEN PayloadValue(popped) ELSE 0)
                st3 == IF Len(st2) > 0 /\ st2[Len(st2)][1] = "param" /\ popped[1] /= "quote" /\ popped[1] /= "backtick" /\ a[2] /= "never"
                       THEN Append(SubSeq(st2, 1, Len(st2) - 1),
                                   <<st2[Len(st2)][1], st2[Len(st2)][2],
                                     st2[Len(st2)][3] + PayloadValue(popped)>>)
                       ELSE st2
            IN fixedTotal(s, i + 1, st3, em2)
          [] a[1] = "groupUp" /\ Len(st) > 0 ->
            fixedTotal(s, i + 1,
                 Append(SubSeq(st, 1, Len(st) - 1), <<k, g + 1, st[Len(st)][3]>>),
                 em)
          [] a[1] = "groupDown" /\ Len(st) > 0 ->
            fixedTotal(s, i + 1,
                 Append(SubSeq(st, 1, Len(st) - 1), <<k, g - 1, st[Len(st)][3]>>),
                 em)
          [] OTHER -> fixedTotal(s, i + 1, st, em)

PayloadsAgree == res.decided => emitAgrees(1) /\ res.emitted = fixedTotal(inp, 1, <<>>, 0)

DepthFailClosed == res.decided => (res.maxd > Cap => res.err)

UnclosedFailsClosed == res.decided => (Len(res.stack) > 0 => res.err)

====
