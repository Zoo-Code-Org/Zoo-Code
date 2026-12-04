---- MODULE CliCommandOutputRenderMC ----
\* Model-checking settings and variant operators for CliCommandOutputRender.
EXTENDS CliCommandOutputRender

MCCmds == {1, 2}

Block(c, wp, n) == IF wp THEN <<PartialFrame(c), FinalFrame(c, n)>> ELSE <<FinalFrame(c, n)>>

\* Sequential order: c1 partial, c1 final, c2 partial, c2 final.
SeqHistories ==
  { Block(1, wp1, n1) \o Block(2, wp2, n2) :
    wp1 \in BOOLEAN, n1 \in BOOLEAN, wp2 \in BOOLEAN, n2 \in BOOLEAN }

\* Background order: c1 partial, c2 partial (c1 keeps running in background),
\* then c1 final, then c2 final.
BgHistories ==
  { <<PartialFrame(1), PartialFrame(2)>> \o <<FinalFrame(1, n1)>> \o <<FinalFrame(2, n2)>> :
    n1 \in BOOLEAN, n2 \in BOOLEAN }

MCHistories == SeqHistories \cup BgHistories

FixedRetireGuard(ts, r) == ts \in r
NoRetireGuard(ts, r) == FALSE

FixedSeenFinalGuard(ts, s) == ts \in s

FixedFinalSink(tr, f) ==
  LET idx == PrefixMatchIdx(tr, f)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxData |-> tr[idx].data, finalData |-> f.data]>>]

NoDropSink(tr, f) == [tr |-> Append(tr, f), ret |-> {}, drop |-> <<>>]

NoFinalBoxSink(tr, f) ==
  LET idx == PrefixMatchIdx(tr, f)
  IN [tr |-> IF idx = 0 THEN tr ELSE RemoveAt(tr, idx),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxData |-> tr[idx].data, finalData |-> f.data]>>]

\* The code before the review-2 fix: drop the NEWEST live partial box overall
\* (no command correlation), regardless of data prefix.
NewestPartialIdx(tr) ==
  IF {i \in 1..Len(tr) : tr[i].kind = "partial"} = {} THEN 0
  ELSE (CHOOSE i \in {i \in 1..Len(tr) : tr[i].kind = "partial"} :
        \A j \in {j \in 1..Len(tr) : tr[j].kind = "partial"} : j <= i)

PositionalDropSink(tr, f) ==
  LET idx == NewestPartialIdx(tr)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxData |-> tr[idx].data, finalData |-> f.data]>>]

====
