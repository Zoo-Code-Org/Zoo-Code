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
  LET idx == SameCommandPartialIdx(tr, f.cmd)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxCmd |-> tr[idx].cmd, finalCmd |-> f.cmd]>>]

NoDropSink(tr, f) == [tr |-> Append(tr, f), ret |-> {}, drop |-> <<>>]

NoFinalBoxSink(tr, f) ==
  LET idx == SameCommandPartialIdx(tr, f.cmd)
  IN [tr |-> IF idx = 0 THEN tr ELSE RemoveAt(tr, idx),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxCmd |-> tr[idx].cmd, finalCmd |-> f.cmd]>>]

\* The code before the review-2 fix: drop the NEWEST live partial box overall
\* (no command identity check), regardless of which command the final belongs
\* to.
PositionalDropSink(tr, f) ==
  LET idx == NewestPartialIdx(tr)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxCmd |-> tr[idx].cmd, finalCmd |-> f.cmd]>>]

====
