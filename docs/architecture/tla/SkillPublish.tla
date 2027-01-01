---- MODULE SkillPublish ----
\* Subsystem: SKILL.md atomic publish with a per-directory queue (skills).
\* Owner PR #2806 (U1 of the #859 split, first writer; depends on #1321, merges first).

\* Source writeSkillFileAtomically is branch-only: fix/skill-md-atomic-publish @ 8a342694ef1
\* (src/services/skills/SkillsManager.ts; NOT on main). The SKILL.md write path is ON main.

\* Source: writeSkillFileAtomically (stage with flag "wx", then rename) and the static per-directory queue
\* keyed by realpath; SkillsManager.ts (branch-only, not on main). Sink: SKILL.md published per directory, and the sidecar sweep.

\* F1: a crash or a failed publish leaves a truncated SKILL.md, so the file holds a partial.
\* F2: two windows publish a read-modify-write from different reads, or a publish happens outside the queue.

\* F3: the sweep removes a sidecar a paused writer owns, before the freshness window.
\* Invariants: F1 PublishIsAllOrNothing; F2 QueueSerializesReadModifyWrite; F3 SweepRespectsFreshnessWindow.

\* Stated limit (residual #2805): the sweep cannot tell a paused writer in another process from a dead one;
\* cross-process pause detection is not modeled; the in-process case is covered by the shared queue.
\* Source limit: directoryQueues at 8a342694ef1 is an in-process Map, so holder models one process only;
\* two separate VS Code windows do not share directoryQueues and can still lose an update.

\* EXPECTED: base cfg passes clean; each variant violates exactly its assigned invariant; state counts
\* under two hundred; null result beyond F1-F3.

\* Configs: carrier pattern (p1918 style), Mode default, MC module. SkillPublish.cfg (Mode=Fixed, must pass)
\* plus .QueuePerPathNotPerDir, .ReadOutsideQueue, .SweepBeforeFreshness, .TruncatedPublish.

\* Oracles: the rename (atomic, same directory), the target stat, the directory realpath (the queue key).
\* Not modeled: permission bits (& 0o777, 0600), skills-root containment, dispose() cancellation, initialize() memoization.

\* Ratchet: 2 covered, 1 added, 3 gap; two review rounds recorded (PR #2966).

\* Covered: the MC module holds the mode constants (PRRT_kwDOSK-bwM7Df8lt).
\* Covered: the queue attribution is branch-only in the header (PRRT_kwDOSK-bwM7Hhche).

\* Added: a published writer does not re-enter the queue (PRRT_kwDOSK-bwM7Df8lv).

\* Gap: published content does not depend on the read (PRRT_kwDOSK-bwM7Df8lx).
\* Gap: an outside read can be followed by an inside publish (PRRT_kwDOSK-bwM7Df8ly).
\* Gap: directoryQueues is an in-process Map, so cross-process window updates are outside this model (PRRT_kwDOSK-bwM7J3KWb).

\* Adjacency: AtomicTextPublish.tla (PR 2965) is the stage-and-rename shape pattern, do not merge;

\* Frontmatter.tla (main) is a different failure (skills parsing), do not touch.
\* Result: the base cfg passed clean (126 distinct states); each variant violated exactly its assigned invariant.

\* Cost: 5 TLC runs (1 base + 4 variants), each under a minute, one worker.
EXTENDS Integers, FiniteSets

Mode == "Fixed"

Wins == {"W1", "W2"}

VARIABLES target, holder, inRegion, readV, staged, pubBy, heldAtPub, sidecar, swept
vars == <<target, holder, inRegion, readV, staged, pubBy, heldAtPub, sidecar, swept>>

\* The payload window w publishes: its read-modify-write result for this directory.
payload(w) == IF w = "W1" THEN "v1" ELSE "v2"

Init ==
  /\ target = "none" /\ holder = "none"
  /\ inRegion = [w \in Wins |-> FALSE]
  /\ readV = [w \in Wins |-> "unread"]
  /\ staged = [w \in Wins |-> "none"]
  /\ pubBy = [w \in Wins |-> "none"]
  /\ heldAtPub = [w \in Wins |-> FALSE]
  /\ sidecar = "none" /\ swept = "none"

\* A window enters the per-directory queue. Fixed lets one window hold the queue;
\* QueuePerPathNotPerDir keys it by path spelling, so an alias and its referent take two keys.

Enter(w) ==
  /\ inRegion[w] = FALSE
  /\ pubBy[w] = "none"
  /\ (Mode = "QueuePerPathNotPerDir" \/ holder = "none" \/ holder = w)
  /\ holder' = w
  /\ inRegion' = [inRegion EXCEPT ![w] = TRUE]
  /\ UNCHANGED <<target, readV, staged, pubBy, heldAtPub, sidecar, swept>>

\* The producer payload is read INSIDE the queue, so a read-modify-write publishes what it read.
ReadIn(w) ==
  /\ inRegion[w]
  /\ readV' = [readV EXCEPT ![w] = target]
  /\ UNCHANGED <<target, holder, inRegion, staged, pubBy, heldAtPub, sidecar, swept>>

\* Stage writes a partial sidecar first, then completes it with the payload.
\* A crash after StagePartial leaves target untouched in Fixed mode.
StagePartial(w) ==
  /\ inRegion[w] /\ readV[w] # "unread" /\ pubBy[w] = "none"
  /\ staged[w] = "none"
  /\ staged' = [staged EXCEPT ![w] = "partial"]
  /\ UNCHANGED <<target, holder, inRegion, readV, pubBy, heldAtPub, sidecar, swept>>

StageComplete(w) ==
  /\ inRegion[w] /\ staged[w] = "partial" /\ pubBy[w] = "none"
  /\ staged' = [staged EXCEPT ![w] = payload(w)]
  /\ UNCHANGED <<target, holder, inRegion, readV, pubBy, heldAtPub, sidecar, swept>>

\* The staged sidecar is renamed over the target; the window leaves the queue. Fixed renames
\* only a complete staged file; TruncatedPublish can rename a partial staged file.

PublishIn(w) ==
  /\ inRegion[w] /\ readV[w] # "unread" /\ pubBy[w] = "none"
  /\ staged[w] \in (IF Mode = "TruncatedPublish" THEN {"partial", payload(w)} ELSE {payload(w)})
  /\ target' = staged[w]
  /\ staged' = [staged EXCEPT ![w] = "none"]
  /\ pubBy' = [pubBy EXCEPT ![w] = w]
  /\ heldAtPub' = [heldAtPub EXCEPT ![w] = TRUE]
  /\ holder' = IF holder = w THEN "none" ELSE holder
  /\ inRegion' = [inRegion EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<readV, sidecar, swept>>

\* The ReadOutsideQueue reading reads and publishes without the queue.
ReadOut(w) ==
  /\ Mode = "ReadOutsideQueue" /\ inRegion[w] = FALSE /\ readV[w] = "unread"
  /\ readV' = [readV EXCEPT ![w] = target]
  /\ UNCHANGED <<target, holder, inRegion, staged, pubBy, heldAtPub, sidecar, swept>>

PublishOut(w) ==
  /\ Mode = "ReadOutsideQueue" /\ readV[w] # "unread" /\ pubBy[w] = "none"
  /\ target' = payload(w)
  /\ pubBy' = [pubBy EXCEPT ![w] = w]
  /\ heldAtPub' = [heldAtPub EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<holder, inRegion, readV, staged, sidecar, swept>>

\* A sidecar left by a previous host is past the freshness window ("old"); a sidecar staged by a
\* paused writer is fresh ("paused").

SidecarOld ==
  /\ sidecar = "none"
  /\ sidecar' = "old"
  /\ UNCHANGED <<target, holder, inRegion, readV, staged, pubBy, heldAtPub, swept>>

SidecarPaused ==
  /\ sidecar = "none"
  /\ sidecar' = "paused"
  /\ UNCHANGED <<target, holder, inRegion, readV, staged, pubBy, heldAtPub, swept>>

\* The sweep removes sidecars left by a previous host after the freshness window. Fixed keeps a
\* fresh sidecar a paused writer owns; SweepBeforeFreshness removes it anyway.

Sweep ==
  /\ swept = "none"
  /\ \/ (sidecar = "old" /\ swept' = "old" /\ sidecar' = "none")
     \/ (Mode = "SweepBeforeFreshness" /\ sidecar = "paused"
        /\ swept' = "paused" /\ sidecar' = "none")
     \/ (Mode # "SweepBeforeFreshness" /\ sidecar = "paused"
        /\ swept' = "none" /\ sidecar' = "paused")
  /\ UNCHANGED <<target, holder, inRegion, readV, staged, pubBy, heldAtPub>>

Next ==
  (\E w \in Wins :
    Enter(w) \/ ReadIn(w) \/ StagePartial(w) \/ StageComplete(w)
    \/ PublishIn(w) \/ ReadOut(w) \/ PublishOut(w))
  \/ SidecarOld \/ SidecarPaused \/ Sweep

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ target \in {"none", "v1", "v2", "partial"}
  /\ holder \in {"none"} \cup Wins
  /\ inRegion \in [Wins -> BOOLEAN]
  /\ readV \in [Wins -> {"unread", "none", "v1", "v2"}]
  /\ staged \in [Wins -> {"none", "partial", "v1", "v2"}]
  /\ pubBy \in [Wins -> {"none"} \cup Wins]
  /\ heldAtPub \in [Wins -> BOOLEAN]
  /\ sidecar \in {"none", "old", "paused"}
  /\ swept \in {"none", "old", "paused"}

\* F1: the published SKILL.md is never a partial.
PublishIsAllOrNothing == target \in {"none", "v1", "v2"}

\* F2: at most one window is inside the read-modify-write region, and every publish happened
\* while its publisher held the queue.

QueueSerializesReadModifyWrite ==
  /\ \A w1, w2 \in Wins : inRegion[w1] /\ inRegion[w2] => w1 = w2
  /\ \A w \in Wins : pubBy[w] # "none" => heldAtPub[w]

\* F3: the sweep never removes a fresh sidecar a paused writer owns.
SweepRespectsFreshnessWindow == swept # "paused"

====
