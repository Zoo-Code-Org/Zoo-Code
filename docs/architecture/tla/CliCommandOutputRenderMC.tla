---- MODULE CliCommandOutputRenderMC ----
\* Model-checking settings and variant operators for CliCommandOutputRender.
EXTENDS CliCommandOutputRender

MCCmds == {1, 2}

\* One execution's block: up to two partial frames (interleaved messages
\* moved the tail, so the second chunk created a new partial id), then the
\* final (new-ts, or same-ts = the tail partial's id).
Block2(c, wp1, wp2, n) ==
  (IF wp1 THEN <<PartialFrame(c, 0)>> ELSE <<>>) \o
  (IF wp2 THEN <<PartialFrame(c, 1)>> ELSE <<>>) \o
  <<FinalFrame(c, n)>>

\* Sequential order: c1 block, then c2 block.
SeqHistories ==
  { Block2(1, w11, w12, n1) \o Block2(2, w21, w22, n2) :
    w11 \in BOOLEAN, w12 \in BOOLEAN, n1 \in BOOLEAN,
    w21 \in BOOLEAN, w22 \in BOOLEAN, n2 \in BOOLEAN }

\* Background order: c1 partial, c2 partial (c1 keeps running in background),
\* then c1 final, then c2 final.
BgHistories ==
  { <<PartialFrame(1, 0), PartialFrame(2, 0)>> \o <<FinalFrame(1, n1)>> \o <<FinalFrame(2, n2)>> :
    n1 \in BOOLEAN, n2 \in BOOLEAN }

MCHistories == SeqHistories \cup BgHistories

FixedRetireGuard(ts, r) == ts \in r
NoRetireGuard(ts, r) == FALSE

FixedSeenFinalGuard(ts, s) == ts \in s

\* The fixed new-ts sink: retire EVERY live partial box of the final's own
\* command, not only the newest match (interleaving created several ids).
FixedFinalSink(tr, f) ==
  [tr |-> Append(RemoveAllMatching(tr, f.cmd), f),
   ret |-> RemovedTss(tr, f.cmd),
   drop |-> [j \in 1..Cardinality(PartialIdxs(tr, f.cmd)) |-> [boxCmd |-> f.cmd, finalCmd |-> f.cmd]]]

\* The fixed same-ts fold: replace the folded box in place (its id stays the
\* final's id) and retire the execution's other partial ids.
FixedFoldSink(tr, idx, f) ==
  LET replaced == ReplaceAt(tr, idx, f)
  IN [tr |-> RemoveAllMatching(replaced, f.cmd),
      ret |-> RemovedTss(replaced, f.cmd),
      drop |-> [j \in 1..Cardinality(PartialIdxs(replaced, f.cmd)) |-> [boxCmd |-> f.cmd, finalCmd |-> f.cmd]]]

\* The code before the review-4 fix: only the newest same-command partial
\* retires on the new-ts path, and the fold leaves the other partial ids of
\* the execution alive.
SingleRetireSink(tr, f) ==
  LET idx == SameCommandPartialIdx(tr, f.cmd)
  IN [tr |-> Append(IF idx = 0 THEN tr ELSE RemoveAt(tr, idx), f),
      ret |-> IF idx = 0 THEN {} ELSE {tr[idx].ts},
      drop |-> IF idx = 0 THEN <<>> ELSE <<[boxCmd |-> tr[idx].cmd, finalCmd |-> f.cmd]>>]

SingleRetireFoldSink(tr, idx, f) == [tr |-> ReplaceAt(tr, idx, f), ret |-> {}, drop |-> <<>>]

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
