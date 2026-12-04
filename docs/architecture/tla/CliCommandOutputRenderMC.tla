---- MODULE CliCommandOutputRenderMC ----
\* Model-checking settings and variant operators for CliCommandOutputRender.
EXTENDS CliCommandOutputRender

MCCmds == {1, 2}

Block(c, wp, n) == IF wp THEN <<PartialFrame(c), FinalFrame(c, n)>> ELSE <<FinalFrame(c, n)>>

MCHistories ==
  { Block(1, wp1, n1) \o Block(2, wp2, n2) :
    wp1 \in BOOLEAN, n1 \in BOOLEAN, wp2 \in BOOLEAN, n2 \in BOOLEAN }

FixedRetireGuard(ts, r) == ts \in r
NoRetireGuard(ts, r) == FALSE

FixedSeenFinalGuard(ts, s) == ts \in s

FixedFinalSink(tr, f) ==
  LET idx == LivePartialIdx(tr, f.cmd)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts}]

NoDropSink(tr, f) == [tr |-> Append(tr, f), ret |-> {}]

NoFinalBoxSink(tr, f) ==
  LET idx == LivePartialIdx(tr, f.cmd)
  IN [tr |-> IF idx = 0 THEN tr ELSE RemoveAt(tr, idx),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts}]

====
