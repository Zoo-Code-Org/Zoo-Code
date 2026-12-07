------------------------------- MODULE SuppressionPrune -------------------------------
(***************************************************************************)
(* Source: ESLint 9.39.5 SuppressionsService.prune(results) and            *)
(* save(suppressions) in node_modules/eslint/lib/services/                 *)
(* suppressions-service.js. The AGENTS.md recipe runs it on one file.      *)
(* Sink: src/eslint-suppressions.json, the checked-in repo-wide ledger.    *)
(* Failures this change must prevent (issue 2713):                         *)
(* 1. A prune run rewrites the ledger bytes of entries whose values it     *)
(*    did not change. Measured on main bd5307d4c: one single-file run on   *)
(*    api/providers/__tests__/anthropic-vertex.spec.ts rewrote all 260     *)
(*    entries, +2339 bytes, every count identical, exit 0.                 *)
(* 2. A prune-path merge removes or lowers entries of files the run did    *)
(*    not lint. ESLint prune keeps unlinted counts (source-verified). The  *)
(*    incident report of dropped entries was a format-churn misread: the   *)
(*    counts round-tripped identical. False alarm recorded. The guard      *)
(*    binds the scoped merge this fix adds.                                *)
(* 3. A prune run that changes no value still rewrites the file.           *)
(*    Measured: the same run wrote a churn-only diff.                      *)
(* 4. A prune run raises a linted entry count. The AGENTS.md recipe        *)
(*    requires the count to never increase.                                *)
(* Invariants, one per failure: UnlintedBytesUnchanged,                    *)
(* UnlintedCountsKept, NoWriteWithoutChange, CountsNeverIncrease.          *)
(* Oracles: the observed violation counts are an input oracle. The prune   *)
(* contract is modelled from the ESLint source: an entry drops to the      *)
(* observed count, a zero count removes the entry, a count at or above     *)
(* the record keeps the record. No ESLint internals are copied.            *)
(* Expectation before the run: the base cfg passes; each sabotage cfg      *)
(* fails exactly its named invariant.                                      *)
(* Results: base cfg passes over 163 distinct states; CountRaise fails     *)
(* CountsNeverIncrease (8 states), NoChangeChurn fails                     *)
(* NoWriteWithoutChange (5), UnlintedBytes fails UnlintedBytesUnchanged    *)
(* (2), UnlintedCounts fails UnlintedCountsKept (2). Polarity reproduced   *)
(* twice (check.sh run plus one direct TLC run per cfg). No new defect     *)
(* beyond issue 2713 was found.                                            *)
(* The fix is scripts/prune-suppressions.mjs: it seeds a temp copy of the  *)
(* ledger, runs ESLint prune on the copy, merges entries whose values      *)
(* changed, and writes canonical bytes only on a real change.              *)
(* Cost: one agent; TLC under a second per cfg.                            *)
(* Ratchet: covered 0, added 0, gap 0 (first version, PR round 1).         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    \* (counts, linted set, observed violations) -> new counts.
    CountsEffect(_, _, _),
    \* (fmts, linted set) -> new per-file byte format.
    FmtsEffect(_, _),
    \* (new counts, old counts, new fmts, old fmts) -> wrote the file.
    WroteEffect(_, _, _, _)

VARIABLES
    \* Per-file suppressed count; 0 models a removed entry.
    counts,
    \* Per-file byte format: "repo" is the canonical checked-in form,
    \* "raw" is the ESLint save form.
    fmts,
    \* Snapshot of counts at the last run start.
    prevCounts,
    \* Snapshot of formats at the last run start.
    prevFmts,
    \* Files the last run linted.
    linted,
    \* Counts the last run observed. Input oracle, not modelled code.
    violations,
    \* Whether the last run wrote the ledger file.
    wrote

vars == <<counts, fmts, prevCounts, prevFmts, linted, violations, wrote>>

Files == {"f1", "f2"}
CountsDom == [Files -> 0..2]
FmtDom == [Files -> {"repo", "raw"}]
ObservedDom == [Files -> 0..2]
ValidRuns == {fs \in SUBSET Files : fs /= {}}

Init ==
    /\ counts = [f \in Files |-> IF f = "f1" THEN 1 ELSE 2]
    /\ fmts = [f \in Files |-> "repo"]
    /\ prevCounts = counts
    /\ prevFmts = fmts
    /\ linted = {}
    /\ violations = [f \in Files |-> 0]
    /\ wrote = FALSE

TypeOK ==
    /\ counts \in CountsDom
    /\ fmts \in FmtDom
    /\ prevCounts \in CountsDom
    /\ prevFmts \in FmtDom
    /\ linted \in SUBSET Files
    /\ violations \in ObservedDom
    /\ wrote \in BOOLEAN

\* ESLint prune contract for a linted file: a zero count removes the
\* entry, a smaller count drops to the observed count, a count at or
\* above the record keeps the record.
CorrectCounts(cd, fs, vd) ==
    [f \in DOMAIN cd |-> IF f \notin fs THEN cd[f]
                       ELSE IF vd[f] = 0 THEN 0
                       ELSE IF vd[f] < cd[f] THEN vd[f]
                       ELSE cd[f]]

\* A correct write keeps the canonical format for every entry.
CorrectFmts(fd, fs) == fd

\* A correct write happens only when some ledger byte changes.
CorrectWrote(nc, pc, nf, pf) == nc /= pc \/ nf /= pf

Run(fs, vd) ==
    /\ prevCounts' = counts
    /\ prevFmts' = fmts
    /\ linted' = fs
    /\ violations' = vd
    /\ counts' = CountsEffect(counts, fs, vd)
    /\ fmts' = FmtsEffect(fmts, fs)
    /\ wrote' = WroteEffect(counts', prevCounts', fmts', prevFmts')

Next == \E fs \in ValidRuns : \E vd \in ObservedDom : Run(fs, vd)

Spec == Init /\ [][Next]_vars

\* Failure 2: unlinted counts must survive a scoped prune run.
UnlintedCountsKept ==
    \A f \in Files \ linted : counts[f] = prevCounts[f]

\* Failure 1: unlinted entries must keep their exact bytes.
UnlintedBytesUnchanged ==
    \A f \in Files \ linted : fmts[f] = prevFmts[f]

\* Failure 3: no write without a byte change.
NoWriteWithoutChange ==
    wrote => counts /= prevCounts \/ fmts /= prevFmts

\* Failure 4: a linted count never rises.
CountsNeverIncrease ==
    \A f \in linted : counts[f] <= prevCounts[f]

(***************************************************************************)
(* Sabotage operators. Each cfg overrides exactly one effect operator.     *)
(***************************************************************************)

\* Drops the entries of every file the run did not lint.
SabDropCounts(cd, fs, vd) ==
    [f \in DOMAIN cd |-> IF f \notin fs THEN 0 ELSE CorrectCounts(cd, fs, vd)[f]]

\* Rewrites every entry in the ESLint save format.
SabRewriteFmts(fd, fs) == [f \in DOMAIN fd |-> "raw"]

\* Writes the file even when no byte changed.
SabAlwaysWrote(nc, pc, nf, pf) == TRUE

\* Stores observed counts verbatim, so a count rises above its old value.
SabCopyObservedCounts(cd, fs, vd) ==
    [f \in DOMAIN cd |-> IF f \in fs THEN vd[f] ELSE cd[f]]

=============================================================================
