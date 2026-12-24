------------------------------- MODULE SuppressionPrune -------------------------------
(***************************************************************************)
(* Source: ESLint 9.39.5 SuppressionsService.prune(results) and            *)
(* save(suppressions) in node_modules/eslint/lib/services/                 *)
(* suppressions-service.js. The AGENTS.md recipe runs it on one file.      *)
(* Sink: src/eslint-suppressions.json, the checked-in repo-wide ledger.    *)
(* Failures this change must prevent (issue 2713):                         *)
(* 1. A prune run rewrites the ledger bytes of entries whose values it     *)
(*    did not change, linted or not. Measured on main bd5307d4c: one       *)
(*    single-file run on api/providers/__tests__/anthropic-vertex.spec.ts  *)
(*    rewrote all 260 entries, +2339 bytes, every count identical, exit 0. *)
(* 2. A prune-path merge removes or lowers entries of unlinted files       *)
(*    whose paths still exist. ESLint prune keeps unlinted counts and      *)
(*    removes counts only for paths gone from disk (stale-path sweep,      *)
(*    suppressions-service.js:115-121), so the merge must qualify the      *)
(*    keep on path existence. The incident report of blanket dropped       *)
(*    entries was a format-churn misread: the counts round-tripped         *)
(*    identical. False alarm recorded.                                     *)
(* 3. A prune run that changes no value still rewrites the file.           *)
(*    Measured: the same run wrote a churn-only diff.                      *)
(* 4. A prune run raises a linted entry count. The AGENTS.md recipe        *)
(*    requires the count to never increase.                                *)
(* 5. A linted entry whose path is gone mid-run keeps its stale count.     *)
(* Invariants, one per failure: UnlintedCountsKept (existence-qualified),  *)
(* BytesUnchangedWhereValueUnchanged (any entry whose count is kept keeps  *)
(* its exact bytes, linted or not), NoWriteWithoutChange,                  *)
(* CountsNeverIncrease, LintedPathGoneRemovesCount.                        *)
(* Oracles: the observed violation counts and the per-file path existence  *)
(* are input oracles. The prune contract is modelled from the ESLint       *)
(* source: an entry drops to the observed count, a zero count removes the  *)
(* entry, a count at or above the record keeps the record, an unlinted     *)
(* count survives only while its path exists. No ESLint internals are      *)
(* copied.                                                                 *)
(* Expectation before the run: the base cfg passes; each sabotage cfg      *)
(* fails exactly its named invariant.                                      *)
(* Results on the first version (pre-review): base cfg passed over 163     *)
(* distinct states; CountRaise failed CountsNeverIncrease (8 states),      *)
(* NoChangeChurn failed NoWriteWithoutChange (5), UnlintedBytes failed     *)
(* UnlintedBytesUnchanged (2), UnlintedCounts failed UnlintedCountsKept    *)
(* (2). Polarity reproduced twice.                                         *)
(* Results on this version: base cfg passes over 649 distinct states;     *)
(* CountRaise fails CountsNeverIncrease (26 states), NoChangeChurn fails  *)
(* NoWriteWithoutChange (17), UnlintedBytes fails                         *)
(* BytesUnchangedWhereValueUnchanged (3), LintedBytes fails               *)
(* BytesUnchangedWhereValueUnchanged (16, attribution confirmed by direct *)
(* TLC run), UnlintedCounts fails UnlintedCountsKept (3), MissingLinted   *)
(* fails LintedPathGoneRemovesCount (2, attribution confirmed by direct   *)
(* TLC run). Each sabotage fails exactly its named invariant.             *)
(* No new defect beyond issue 2713 was found.                             *)
(* The fix is scripts/prune-suppressions.mjs: it seeds a temp copy of the  *)
(* ledger, runs ESLint prune on the copy, merges entries whose values      *)
(* changed, and writes canonical bytes only on a real change.              *)
(* Cost: one agent; TLC under a minute per cfg.                            *)
(* Ratchet: covered 0, added 4, gap 0. Added for CodeRabbit round 1 on     *)
(* PR 2892 (2026-12-07): the stale-path existence oracle for failure 2     *)
(* (thread on SuppressionPrune.tla line 98) and the generalized byte       *)
(* preservation for unchanged linted entries with the LintedBytes          *)
(* sabotage (thread on line 128). Added for CodeRabbit round 2 on the      *)
(* same PR: the sweep also removes a linted entry whose path vanished in   *)
(* the async lint-to-sweep window (thread on line 123). Added for          *)
(* CodeRabbit round 3 on the same PR: LintedPathGoneRemovesCount pins the  *)
(* sweep rule with its own invariant and the MissingLinted sabotage        *)
(* (reply thread on line 129).                                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    \* (counts, linted set, observed violations, path exists) -> new counts.
    CountsEffect(_, _, _, _),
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
    \* Whether each path still exists. Input oracle, not modelled code.
    exists,
    \* Whether the last run wrote the ledger file.
    wrote

vars == <<counts, fmts, prevCounts, prevFmts, linted, violations, exists, wrote>>

Files == {"f1", "f2"}
CountsDom == [Files -> 0..2]
FmtDom == [Files -> {"repo", "raw"}]
ObservedDom == [Files -> 0..2]
ExistsDom == [Files -> BOOLEAN]
ValidRuns == {fs \in SUBSET Files : fs /= {}}

Init ==
    /\ counts = [f \in Files |-> IF f = "f1" THEN 1 ELSE 2]
    /\ fmts = [f \in Files |-> "repo"]
    /\ prevCounts = counts
    /\ prevFmts = fmts
    /\ linted = {}
    /\ violations = [f \in Files |-> 0]
    /\ exists = [f \in Files |-> TRUE]
    /\ wrote = FALSE

TypeOK ==
    /\ counts \in CountsDom
    /\ fmts \in FmtDom
    /\ prevCounts \in CountsDom
    /\ prevFmts \in FmtDom
    /\ linted \in SUBSET Files
    /\ violations \in ObservedDom
    /\ exists \in ExistsDom
    /\ wrote \in BOOLEAN

\* ESLint prune contract for a linted file: a zero count removes the
\* entry, a smaller count drops to the observed count, a count at or
\* above the record keeps the record. An unlinted entry keeps its count
\* while its path exists; the stale-path sweep removes it otherwise. The
\* sweep also removes a linted entry whose path vanished in the async
\* window between the lint and the sweep.
CorrectCounts(cd, fs, vd, ex) ==
    [f \in DOMAIN cd |-> IF f \notin fs THEN (IF ex[f] THEN cd[f] ELSE 0)
                         ELSE IF ~ex[f] THEN 0
                         ELSE IF vd[f] = 0 THEN 0
                         ELSE IF vd[f] < cd[f] THEN vd[f]
                         ELSE cd[f]]

\* A correct write keeps the canonical format for every entry.
CorrectFmts(fd, fs) == fd

\* A correct write happens only when some ledger byte changes.
CorrectWrote(nc, pc, nf, pf) == nc /= pc \/ nf /= pf

Run(fs, vd, ex) ==
    /\ prevCounts' = counts
    /\ prevFmts' = fmts
    /\ linted' = fs
    /\ violations' = vd
    /\ exists' = ex
    /\ counts' = CountsEffect(counts, fs, vd, ex)
    /\ fmts' = FmtsEffect(fmts, fs)
    /\ wrote' = WroteEffect(counts', prevCounts', fmts', prevFmts')

Next == \E fs \in ValidRuns : \E vd \in ObservedDom : \E ex \in ExistsDom : Run(fs, vd, ex)

Spec == Init /\ [][Next]_vars

\* Failure 2: unlinted counts must survive a scoped prune run while the
\* path still exists.
UnlintedCountsKept ==
    \A f \in Files \ linted : exists[f] => counts[f] = prevCounts[f]

\* Failure 1: an entry whose count is kept keeps its exact bytes,
\* linted or not. A kept count is one the run did not lower or remove.
BytesUnchangedWhereValueUnchanged ==
    \A f \in Files : counts[f] = prevCounts[f] => fmts[f] = prevFmts[f]

\* Failure 3: no write without a byte change.
NoWriteWithoutChange ==
    wrote => counts /= prevCounts \/ fmts /= prevFmts

\* Failure 4: a linted count never rises.
CountsNeverIncrease ==
    \A f \in linted : counts[f] <= prevCounts[f]

\* Failure 5: the stale-path sweep removes a linted entry whose path is
\* gone, so its kept count cannot survive the run.
LintedPathGoneRemovesCount ==
    \A f \in linted : ~exists[f] => counts[f] = 0

(***************************************************************************)
(* Sabotage operators. Each cfg overrides exactly one effect operator.     *)
(***************************************************************************)

\* Drops the entries of every file the run did not lint, ignoring the
\* stale-path existence rule.
SabDropCounts(cd, fs, vd, ex) ==
    [f \in DOMAIN cd |-> IF f \notin fs THEN 0 ELSE CorrectCounts(cd, fs, vd, ex)[f]]

\* Rewrites every entry in the ESLint save format.
SabRewriteFmts(fd, fs) == [f \in DOMAIN fd |-> "raw"]

\* Rewrites only linted entries in the ESLint save format.
SabRewriteLintedFmts(fd, fs) ==
    [f \in DOMAIN fd |-> IF f \in fs THEN "raw" ELSE fd[f]]

\* Writes the file even when no byte changed.
SabAlwaysWrote(nc, pc, nf, pf) == TRUE

\* Stores observed counts verbatim, so a count rises above its old value.
SabCopyObservedCounts(cd, fs, vd, ex) ==
    [f \in DOMAIN cd |-> IF f \in fs THEN vd[f] ELSE cd[f]]

\* Keeps a linted entry's stale count when its path is gone: drops only
\* the missing-path conjunct of the sweep rule.
SabKeepMissingLintedCounts(cd, fs, vd, ex) ==
    [f \in DOMAIN cd |-> IF f \notin fs THEN (IF ex[f] THEN cd[f] ELSE 0)
                         ELSE IF ~ex[f] THEN cd[f]
                         ELSE IF vd[f] = 0 THEN 0
                         ELSE IF vd[f] < cd[f] THEN vd[f]
                         ELSE cd[f]]

=============================================================================
