---- MODULE TaskHistoryDelete ----
\* Subsystem: task-history delete - removeTaskFile verdicts across the four stages.
\* Owner PR #2445 (U9 rung 4, first writer). Source removeTaskFile is branch-only, on branch

\* fws/u9b-task-history-provider-and-tools @ 902c1342fb (src/core/task-persistence/TaskHistoryStore.ts; NOT on main).
\* delete()/deleteMany() and deleteJsonFile are ON main.

\* Source: removeTaskFile (branch-only); delete/deleteMany with deleteJsonFile (main); lock key from resolveLockKey.
\* Sink: the deleted history entry and its verdict; the cache entry kept on a blocked stage.

\* F1: the delete reports a verdict inferred from an errno instead of naming the stage.
\* F2: a blocked stage removes the canonical file or drops the cache entry.

\* F3: the delete unlinks beside a lock another key now covers, so a foreign file is removed.
\* Invariants: F1 VerdictNamesTheStage; F2 BlockedStageKeepsCanonicalAndCache;

\* F3 AliasAndReferentOneLock and RetargetedDeleteNoForeignRemoval (one failure, two checks).
\* EXPECTED: base cfg passes clean; each variant violates exactly its assigned invariant; state counts

\* in the hundreds; DeleteBesideForeignLock also reaches AliasAndReferentOneLock; null result beyond F1-F3.
\* Configs: carrier pattern (p1918 style), Mode default, MC module. TaskHistoryDelete.cfg (Mode=Fixed, must pass)

\* plus .VerdictFromErrno, .SweepAfterUnlink, .DeleteBesideForeignLock, .BlockedStageDropsCache.
\* Oracles: resolveLockKey (realpath identity), the swept-directory readdir report, writer serialization.

\* Not modeled: _certifyAbsentUnderLock directory spelling, the deleteMany batch shape, TaskHistoryDeleteError raising.
\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.

\* Adjacency: HistoryStoreCache.tla (PR #2846, fix/2812-reconcile-drift @ ab9a7802a0) sibling citation,
\* not an extend target; RecoveryReader.tla (PR 2965) recovery half; WriteChainTargetCheck.tla (#1918) recheck.

\* Result: the base cfg passed clean (44 distinct states); each variant violated exactly its assigned invariant.
\* Cost: 6 TLC runs (1 base + 4 variants + 1 probe), each under a minute, one worker.

EXTENDS Integers

Mode == "Fixed"

\* The verdicts the locked operation names from inside itself (body of #2445).
StageNamedVerdicts == {"removed", "blocked", "retargeted", "absent", "present", "uncheckable"}

VARIABLES canon, leftover, moved, lockHolder, keyDel, verdict, cache, foreign, foreignRemoved
vars == <<canon, leftover, moved, lockHolder, keyDel, verdict, cache, foreign, foreignRemoved>>

Init ==
  /\ canon = "v1" /\ leftover = "none" /\ moved = FALSE /\ lockHolder = "none"
  /\ keyDel = "none" /\ verdict = "none" /\ cache = "kept"
  /\ foreign = "none" /\ foreignRemoved = FALSE

\* An interrupted write leaves a .new_/.bak_ leftover; the oracle picks which kind.
LeftoverLeft ==
  /\ leftover = "none"
  /\ leftover' \in {"removable", "unremovable"}
  /\ UNCHANGED <<canon, moved, lockHolder, keyDel, verdict, cache, foreign, foreignRemoved>>

\* The caller resolves the lock key for the named path (resolveLockKey).
CallerResolve ==
  /\ keyDel = "none"
  /\ keyDel' = "K"
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, verdict, cache, foreign, foreignRemoved>>

\* A writer publishes a newer version through the alias or the referent spelling; the moved
\* target is now covered by another lock key.

WriterMove ==
  /\ lockHolder = "none" /\ canon = "v1"
  /\ canon' = "v2" /\ moved' = TRUE /\ foreign' = "present"
  /\ UNCHANGED <<leftover, lockHolder, keyDel, verdict, cache, foreignRemoved>>

\* The deleter takes the per-file lock for the resolved publish target, then re-derives the key inside it:
\* Fixed keeps one key for the referent; DeleteBesideForeignLock derives another after the move and unlinks beside it.

DelLock ==
  /\ keyDel = "K" /\ lockHolder = "none"
  /\ keyDel' = IF (Mode = "DeleteBesideForeignLock" /\ moved) THEN "other" ELSE "K"
  /\ lockHolder' = "del"
  /\ UNCHANGED <<canon, leftover, moved, verdict, cache, foreign, foreignRemoved>>

\* Re-derivation inside the held lock finds the target moved: retargeted, and nothing is removed.
DelRetarget ==
  /\ lockHolder = "del" /\ moved /\ verdict = "none"
  /\ verdict' = "retargeted"
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, cache, foreign, foreignRemoved>>

\* The sweep removes a removable leftover before the unlink, in deleteJsonFile order.
SweepRemovable ==
  /\ lockHolder = "del" /\ verdict = "none" /\ leftover = "removable"
  /\ leftover' = "none"
  /\ UNCHANGED <<canon, moved, lockHolder, keyDel, verdict, cache, foreign, foreignRemoved>>

\* A leftover it cannot remove returns blocked and the canonical file stays; SweepAfterUnlink
\* runs the unlink first, so the blocked verdict lands on an already-removed canonical.

DelSweepBlocked ==
  /\ lockHolder = "del" /\ verdict = "none" /\ leftover = "unremovable"
  /\ (Mode # "SweepAfterUnlink" => canon # "none")
  /\ verdict' = "blocked"
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, cache, foreign, foreignRemoved>>

\* The unlink succeeds; the verdict names the unlink stage.
DelUnlink ==
  /\ lockHolder = "del" /\ verdict = "none" /\ ~moved /\ leftover # "unremovable" /\ canon # "none"
  /\ canon' = "none" /\ verdict' = "removed"
  /\ UNCHANGED <<leftover, moved, lockHolder, keyDel, cache, foreign, foreignRemoved>>

\* SweepAfterUnlink unlinks first and leaves the verdict unset for the sweep stage to name.
DelUnlinkEarly ==
  /\ Mode = "SweepAfterUnlink" /\ verdict = "none" /\ ~moved /\ canon # "none"
  /\ canon' = "none"
  /\ UNCHANGED <<leftover, moved, lockHolder, keyDel, verdict, cache, foreign, foreignRemoved>>

\* When the swept directory reports itself gone, the named path is asked; the verdict names the
\* report from inside the locked operation.

NamedVerdict ==
  /\ lockHolder = "del" /\ verdict = "none"
  /\ verdict' \in {"present", "uncheckable", "absent"}
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, cache, foreign, foreignRemoved>>

\* VerdictFromErrno infers the verdict from the unlink errno instead of naming the stage.
VerdictErrno ==
  /\ Mode = "VerdictFromErrno" /\ verdict = "none"
  /\ verdict' = "errno-inferred"
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, cache, foreign, foreignRemoved>>

\* BlockedStageDropsCache keeps reporting but drops the cache entry on a blocked stage.
CacheDrop ==
  /\ Mode = "BlockedStageDropsCache" /\ verdict = "blocked"
  /\ cache' = "dropped"
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, verdict, foreign, foreignRemoved>>

\* DeleteBesideForeignLock unlinks beside a lock another key now covers.
DelUnlinkForeign ==
  /\ Mode = "DeleteBesideForeignLock" /\ moved /\ keyDel = "other" /\ foreign = "present"
  /\ foreign' = "none" /\ foreignRemoved' = TRUE
  /\ UNCHANGED <<canon, leftover, moved, lockHolder, keyDel, verdict, cache>>

Next ==
  LeftoverLeft \/ CallerResolve \/ WriterMove \/ DelLock \/ DelRetarget \/ SweepRemovable
  \/ DelSweepBlocked \/ DelUnlink \/ DelUnlinkEarly \/ NamedVerdict \/ VerdictErrno
  \/ CacheDrop \/ DelUnlinkForeign

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ canon \in {"none", "v1", "v2"}
  /\ leftover \in {"none", "removable", "unremovable"}
  /\ moved \in BOOLEAN
  /\ lockHolder \in {"none", "del"}
  /\ keyDel \in {"none", "K", "other"}
  /\ verdict \in {"none"} \cup StageNamedVerdicts \cup {"errno-inferred"}
  /\ cache \in {"kept", "dropped"}
  /\ foreign \in {"none", "present"}
  /\ foreignRemoved \in BOOLEAN

\* F1: every verdict names the stage that produced it; an errno-inferred verdict is not one.
VerdictNamesTheStage == verdict = "none" \/ verdict \in StageNamedVerdicts

\* F2: a blocked stage keeps the canonical file and the cache entry.
BlockedStageKeepsCanonicalAndCache ==
  verdict = "blocked" => canon # "none" /\ cache = "kept"

\* F3: the deleter's key is the referent's key (alias and referent take one lock), and a
\* retargeted delete removes no foreign file.

AliasAndReferentOneLock == keyDel = "none" \/ keyDel = "K"
RetargetedDeleteNoForeignRemoval == ~foreignRemoved

====
