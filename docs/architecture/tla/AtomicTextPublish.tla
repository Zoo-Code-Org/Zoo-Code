---- MODULE AtomicTextPublish ----
\* Purpose: safeWriteText atomic text publish: stage, fsync, backup copy, commit, verdict.

\* Source: safeWriteText (PR #1910), branch-only fws/u1-atomic-publish @ cba4fe06f6, NOT on main;
\*   DiffViewProvider.saveDirectly (main) probes write permission on the target before publish.

\* Sink: the published bytes at the canonical target and the typed publish verdict.

\* F1: a crash, refusal, or concurrent actor leaves the target a mix of two versions, a partial stage, or a moved-away path.

\* F2a: a post-commit failure is classified not-committed while content is already on disk, or the reverse.
\* F2b: saveDirectly publishes without checking write permission on the absolute target.

\* Invariants: F1 EveryReadIsOneCompletedPublish; F2a CommitVerdictMatchesDisk; F2b PermissionBeforePublish.

\* EXPECTED: base cfg passes clean; NoStageIsolation and MoveBackup violate EveryReadIsOneCompletedPublish;
\*   NoParentFsync and VerdictSwapped violate CommitVerdictMatchesDisk; ProbeSkipped violates PermissionBeforePublish.

\* Configs: AtomicTextPublish.cfg (Mode=Fixed, must pass) plus .NoStageIsolation, .MoveBackup,
\*   .NoParentFsync, .VerdictSwapped, .ProbeSkipped.

\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.
\* Adjacency: WriteChainReservation.tla and WriteChainTargetCheck.tla (branch #1918) carry the lock and target-check baseline; StreamReadCancellation.tla is the settlement reference.

\* Result: base cfg passed clean (20 states); each variant violated exactly its assigned invariant.
\* Cost: 6 TLC runs (1 base + 5 variants), each under a minute, one worker.

EXTENDS Integers, FiniteSets

Mode == "Fixed"

TgtVals   == {"none", "old", "new", "partial"}
ProbeVals == {"none", "ok", "denied"}
VerdictVals == {"none", "committed", "not-committed", "durability-error"}

VARIABLES tgt, staged, peer, probe, backup, verdict
vars == <<tgt, staged, peer, probe, backup, verdict>>

Init ==
  /\ tgt = "old" /\ staged = "none" /\ peer = "none" /\ probe = "none"
  /\ backup = "none" /\ verdict = "none"

\* saveDirectly permission probe on the absolute target. ProbeSkipped skips the probe entirely.
Probe ==
  /\ Mode # "ProbeSkipped" /\ probe = "none"
  /\ probe' \in {"ok", "denied"} /\ UNCHANGED <<tgt, staged, peer, backup, verdict>>

\* Stage the payload into the private per-write staging directory, then fsync it.
Stage ==
  /\ (probe = "ok" \/ Mode = "ProbeSkipped") /\ staged = "none"
  /\ staged' = "full" /\ UNCHANGED <<tgt, peer, probe, backup, verdict>>

\* A peer stages a partial into the SAME staging directory (NoStageIsolation only).
PeerStagePartial ==
  /\ Mode = "NoStageIsolation" /\ peer = "none"
  /\ peer' = "partial" /\ UNCHANGED <<tgt, staged, probe, backup, verdict>>

\* The shared staging name lets the peer's partial be renamed onto the canonical path.
PeerPartialPublish ==
  /\ Mode = "NoStageIsolation" /\ peer = "partial" /\ probe = "ok" /\ verdict = "none"
  /\ tgt' = "partial" /\ UNCHANGED <<staged, peer, probe, backup, verdict>>

\* Backup: a copy leaves the canonical in place; MoveBackup moves it away instead.
BackupCopy ==
  /\ tgt = "old" /\ backup = "none"
  /\ backup' = "copy"
  /\ tgt' = IF Mode = "MoveBackup" THEN "none" ELSE "old"
  /\ UNCHANGED <<staged, peer, probe, verdict>>

\* Commit: one rename of the staged file onto the canonical path; the verdict is committed.
Commit ==
  /\ (probe = "ok" \/ Mode = "ProbeSkipped") /\ staged = "full" /\ verdict = "none"
  /\ tgt' = "new" /\ verdict' = "committed"
  /\ UNCHANGED <<staged, peer, probe, backup>>

\* Post-commit durability: fsync the parent directory. Fixed reports a typed error; the
\* NoParentFsync reading swallows the failure into the generic not-committed path.

FsyncParent ==
  /\ tgt = "new" /\ verdict = "committed"
  /\ \/ verdict' = "committed"
     \/ (Mode = "NoParentFsync" /\ verdict' = "not-committed")
     \/ (Mode # "NoParentFsync" /\ verdict' = "durability-error")
  /\ UNCHANGED <<tgt, staged, peer, probe, backup>>

\* A pre-commit refusal. VerdictSwapped reports committed while no content has landed.
FailPreCommit ==
  /\ verdict = "none" /\ tgt # "new"
  /\ verdict' = IF Mode = "VerdictSwapped" THEN "committed" ELSE "not-committed"
  /\ UNCHANGED <<tgt, staged, peer, probe, backup>>

Next ==
  Probe \/ Stage \/ PeerStagePartial \/ PeerPartialPublish \/ BackupCopy \/ Commit
  \/ FsyncParent \/ FailPreCommit

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ tgt \in TgtVals
  /\ staged \in {"none", "full"}
  /\ peer \in {"none", "partial"}
  /\ probe \in ProbeVals
  /\ backup \in {"none", "copy"}
  /\ verdict \in VerdictVals

\* F1: reads see only completed publish content, and a backup never strands an absent target.
EveryReadIsOneCompletedPublish ==
  /\ tgt \in {"none", "old", "new"}
  /\ (backup = "copy" => tgt # "none")

\* F2a: the verdict matches what is on disk.
CommitVerdictMatchesDisk ==
  /\ (verdict \in {"committed", "durability-error"} => tgt = "new")
  /\ (verdict = "not-committed" => tgt # "new")

\* F2b: new content is published only after a successful probe.
PermissionBeforePublish ==
  (tgt \in {"new", "partial"} => probe = "ok")

====
