---- MODULE ShellScanStateMC ----
\* Model-checking settings for ShellScanState. Each Action* operator is one variant.
\* The bounds Cap and MaxG live here. The spec keeps them as constants.
EXTENDS ShellScanState

MaxLen == 4
CapVal == 1
MaxGVal == 2
MCInputs == UNION {[1..n -> Alphabet] : n \in 0..MaxLen}

\* Sabotage: each closer pops each top frame, except at top level.
ActionPopAny(k, b, g) ==
  IF (b = ")" \/ b = "}") /\ k /= "none" THEN <<"pop", "topOnly">>
  ELSE FixedAction(k, b, g)

\* Sabotage: a group closer pops the frame. Group depth has no effect.
ActionIgnoreGroup(k, b, g) ==
  IF b = ")" /\ k = "sub" /\ g > 0 THEN <<"pop", "topOnly">>
  ELSE FixedAction(k, b, g)

\* Sabotage: each pop emits, also at a depth above zero.
ActionEmitNested(k, b, g) ==
  LET a == FixedAction(k, b, g)
  IN IF a[1] = "pop" THEN <<a[1], "always">> ELSE a

\* Sabotage: the depth cap gives no error.
ErrNoCap(st, mx) == Len(st) > 0

\* Sabotage: top-level payloads emit at twice the value.
\* The emit flags stay unchanged. Only PayloadsAgree can reject this variant.
PayDoubleTop(f) == IF f[1] = "sub" THEN 2 ELSE PayloadValue(f)

====
