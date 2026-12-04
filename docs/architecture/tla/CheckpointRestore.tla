---- MODULE CheckpointRestore ----
\* Models restoreCheckpoint (src/services/checkpoints/ShadowCheckpointService.ts).
\* Caller: checkpointRestore (src/core/checkpoints/index.ts), driven by the webview "Restore Changes" button.
\* Source: the shadow repo trees (files checkpoint commits recorded). Sink: the git clean + git reset pair in restoreCheckpoint.
\* Failure: a checkpoint restore deletes files that were never part of any checkpoint, so unrelated project files are permanently destroyed.
\* Invariant: RestoreOnlyDeletesKnown. Only file existence is modeled; content reversion is not.
\* Domain: "a" and "b" are task files that a checkpoint commits. "u" is a user file created after the last commit. Files created by workspace commands are the same as "u": no checkpoint ever recorded them.
\* Restore targets the empty base tree: the maximal real restore. Deeper targets delete a subset.
\* Expect: the base cfg holds. BlindClean fails RestoreOnlyDeletesKnown on the trace Create, Commit, Create(u), Restore.
\* Result: base holds in 307 distinct states. BlindClean fails RestoreOnlyDeletesKnown, with "u" deleted.
\* Replay: the vitest tests in ShadowCheckpointService.spec.ts run the real service on a sandbox workspace.
\* Property test: ShadowCheckpointService.spec.ts "restores to an earlier checkpoint without deleting files no checkpoint recorded".
\* Not modeled: excludes and ignore patterns (excluded files never enter a commit or the clean set), nested repos, branch layout, message rewind.
\* Cost: TLC runs in under 1 second.
\* Review: 0 covered, 0 added, 0 gap.

CONSTANTS Files,                    \* file names in the workspace
          DeletionRule(_, _, _)     \* the deletion set a restore computes; overridden per cfg

VARIABLES disk,                     \* files present in the workspace
          tracked,                  \* files in the shadow repo HEAD tree (last checkpoint commit)
          everTracked,              \* files that ANY checkpoint commit recorded
          deleted                   \* files a restore has removed from the workspace, cumulative

\* The bound rule: reset --hard deletes tracked files the target tree does not hold.
BoundDeletion(dsk, trkd, tgt) == (dsk \cap trkd) \ tgt

\* The sabotage rule: git clean -f -d -f deletes every workspace file the target does not hold.
BlindDeletion(dsk, trkd, tgt) == dsk \ tgt

\* Any file may appear on disk outside a checkpointed turn.
Create(f) ==
    f \in Files
    /\ f \notin disk
    /\ disk' = disk \cup {f}
    /\ UNCHANGED <<tracked, everTracked, deleted>>

\* saveCheckpoint: git add . + commit. The new HEAD tree is the current disk.
Commit ==
    disk # tracked
    /\ tracked' = disk
    /\ everTracked' = everTracked \cup disk
    /\ UNCHANGED <<disk, deleted>>

\* Restore to the base tree (empty here). Deletion follows the configured rule.
Restore ==
    LET del == DeletionRule(disk, tracked, {})
    IN disk' = disk \ del
       /\ deleted' = deleted \cup del
       /\ UNCHANGED <<tracked, everTracked>>

Next ==
    (\E f \in Files : Create(f))
    \/ Commit
    \/ Restore
    \/ UNCHANGED <<disk, tracked, everTracked, deleted>>

vars == <<disk, tracked, everTracked, deleted>>

Init ==
    disk = {}
    /\ tracked = {}
    /\ everTracked = {}
    /\ deleted = {}

Spec == Init /\ [][Next]_vars

TypeOK ==
    disk \subseteq Files
    /\ tracked \subseteq Files
    /\ everTracked \subseteq Files
    /\ deleted \subseteq Files

\* Safety: a restore deletes only files some checkpoint commit recorded.
RestoreOnlyDeletesKnown == deleted \subseteq everTracked

====
