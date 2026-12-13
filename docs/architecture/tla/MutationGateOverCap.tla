---- MODULE MutationGateOverCap ----
\* Purpose: the per-file billing that enters the mutation-gate over-cap failure message.
\* Source: the per-file billing rule in scripts/stryker-diff.mjs (shared with #1924 and #2450);

\*   branch-only (fix/2654-mutation-overcap-breakdown @ b6dfd70899, PR #2661): failure.billedFiles
\*   sorted largest-first, ties by path; main reports only the package total.

\* Sink: the stderr over-cap line and per-file rows, the "Largest contributors" clause, and the
\*   failure object (branch-only). Cap stands for MAX_CHANGED_LINES = 500, unchanged.

\*  F1 The over-cap failure names only the package total, not the file that carries the excess.
\*  F2 The reported count and the listed files disagree, steering to the wrong file or size.

\* Invariants: OverCapBreakdownComplete (F1), BreakdownSums (F2), OrderedLargestFirst (order rule).

\* EXPECTED: base cfg passes; OmittedFile violates OverCapBreakdownComplete; CountMismatch
\*   violates BreakdownSums; OrderedLargestFirst holds in all three runs.

\* Null result: no failure beyond F1-F2.

\* Configs: MutationGateOverCap.cfg (Mode=Fixed) must pass; .OmittedFile and .CountMismatch
\*   each fail exactly their assigned invariant.

\* Ratchet: 1 covered, 2 added, 0 gap (PR 2970: the MC module layout was already in place; the
\*   long header blocks were split; OrderedLargestFirst added for the row-order rule).

\* Result: base PASS (355 states, 230 distinct); OmittedFile FAIL OverCapBreakdownComplete (130/126);
\*   CountMismatch FAIL BreakdownSums (130/126). Cost: 3 runs, each under 2 seconds on TLC 2.19, 1 worker.

\* Adjacency: no mutation-gate spec yet; EvalWorkflow.tla is the pipeline precedent;
\*   batch-1 siblings on docs/tla-misc-specs1 @ 984ab43f15 (PR 2969).


EXTENDS Integers, FiniteSets, Sequences

CONSTANTS Cap

Mode == "Fixed"

Files == {"a", "b", "c"}
Counts == 1 .. 4
Allowed == {0} \union Counts   (* 0 = not billed: excluded by the rule or zero lines *)

VARIABLES billed, rows, total, fired
vars == <<billed, rows, total, fired>>

Listed(b) == {f \in Files : b[f] > 0}
Sum(b) == b["a"] + b["b"] + b["c"]

\* Largest-first order, ties by path (PathNo stands for the path string order).
PathNo(f) == IF f = "a" THEN 1 ELSE IF f = "b" THEN 2 ELSE 3
Above(f, g, b) == (b[f] > b[g]) \/ (b[f] = b[g] /\ PathNo(f) < PathNo(g))
Rank(f, b) == IF b[f] > 0 THEN Cardinality({g \in Listed(b) : Above(g, f, b)}) ELSE -1
RankMap(b) == [f \in Files |-> Rank(f, b)]

\* The emission order: every billed file once, largest first.
Ordered(b) ==
  [k \in 1 .. Cardinality(Listed(b)) |->
    IF RankMap(b)["a"] = k - 1 THEN "a"
    ELSE IF RankMap(b)["b"] = k - 1 THEN "b"
    ELSE "c"]

\* OmitLast drops the smallest listed file (the OmittedFile sabotage).
OmitLast(b) ==
  IF Cardinality(Listed(b)) <= 1 THEN <<>>
  ELSE SubSeq(Ordered(b), 1, Cardinality(Listed(b)) - 1)

\* LastListed is the smallest listed file (the CountMismatch sabotage target).
LastListed(b) ==
  IF Cardinality(Listed(b)) = 0 THEN "a"
  ELSE Ordered(b)[Cardinality(Listed(b))]

SumOf(s, b) ==
  IF Len(s) = 0 THEN 0
  ELSE IF Len(s) = 1 THEN b[s[1]]
  ELSE IF Len(s) = 2 THEN b[s[1]] + b[s[2]]
  ELSE b[s[1]] + b[s[2]] + b[s[3]]

Init ==
  /\ billed \in [Files -> Allowed]
  /\ rows = <<>>
  /\ total = 0
  /\ fired = FALSE

\* Compose emits the over-cap breakdown: Fixed = full list, largest first, true total;
\*   OmittedFile drops the smallest row, total from listed rows; CountMismatch drops one file count.

Compose ==
  /\ fired' = (Sum(billed) > Cap)
  /\ (Sum(billed) > Cap =>
      /\ (Mode = "Fixed" =>
          /\ rows' = Ordered(billed)
          /\ total' = Sum(billed))
      /\ (Mode = "OmittedFile" =>
          /\ rows' = OmitLast(billed)
          /\ total' = SumOf(rows', billed))
      /\ (Mode = "CountMismatch" =>
          /\ rows' = Ordered(billed)
          /\ total' = Sum(billed) - billed[LastListed(billed)]))
  /\ (~(Sum(billed) > Cap) =>
      /\ rows' = <<>>
      /\ total' = 0)
  /\ UNCHANGED billed

Next == Compose

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ billed \in [Files -> Allowed]
  /\ rows \in Seq(Files)
  /\ total \in 0 .. 12
  /\ fired \in BOOLEAN

\* F1: the breakdown lists every billed file once, largest first.
OverCapBreakdownComplete == fired => rows = Ordered(billed)

\* F2: the listed counts sum to the reported package total.
BreakdownSums == fired => total = SumOf(rows, billed)

\* Order rule: rows are largest first, ties by path; the check reads the rows directly.
\* PR 2970 review: a reversed Above changes both sides of F1, so F1 misses the order rule.
OrderedLargestFirst == fired =>
  /\ \A i \in DOMAIN rows : rows[i] \in Listed(billed)
  /\ \A i, j \in DOMAIN rows :
       i < j =>
         (billed[rows[i]] > billed[rows[j]])
         \/ (billed[rows[i]] = billed[rows[j]] /\ PathNo(rows[i]) < PathNo(rows[j]))
====
