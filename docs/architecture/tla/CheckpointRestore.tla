---- MODULE CheckpointRestore ----
\* Models restoreCheckpoint (src/services/checkpoints/ShadowCheckpointService.ts).
\* Caller: checkpointRestore (src/core/checkpoints/index.ts), driven by the webview "Restore Changes" button.
\* Source: the shadow repo trees (files checkpoint commits recorded). Sink: the index reset + refusal check + git reset pair in restoreCheckpoint.
\* Failure: a checkpoint restore deletes files that were never part of any checkpoint, so unrelated project files are permanently destroyed.
\* Failure 2: a restore deletes an untracked path because git needs its path (or a parent of it) to write the target tree.
\* Invariant: RestoreOnlyDeletesKnown. Only file existence is modeled; content reversion is not.
\* Domain: "a" is a task file that a checkpoint commits. "u" is a user file created after the last commit. "a/u.txt" is a user file under directory "a". Files created by workspace commands are the same as "u": no checkpoint ever recorded them.
\* Paths are plain names; the only strict prefix pair in this domain is "a" before "a/u.txt", so a blocking write is modeled by that one pair.
\* Targets: a restore may target the base tree (empty here) or any tree a checkpoint committed, so nonempty targets and blocking paths are reachable (PR #2855 round 1, discussion_r4807632861).
\* The refusal rule mirrors the code: the restore refuses to run while an untracked path blocks the target tree, so no untracked path is ever deleted.
\* Expect: the base cfg holds. BlindClean fails RestoreOnlyDeletesKnown on the trace Create, Commit, Create(u), Restore. BlockerClean fails RestoreOnlyDeletesKnown on the trace Create(a), Commit, Restore({}), Create(a/u.txt), Restore({a}).
\* Result: base holds in 512 distinct states. BlindClean fails RestoreOnlyDeletesKnown, with "u" deleted (7 distinct states). BlockerClean fails RestoreOnlyDeletesKnown, with "a/u.txt" deleted (48 distinct states).
\* Replay: the vitest tests in ShadowCheckpointService.spec.ts run the real service on a sandbox workspace.
\* Property tests: ShadowCheckpointService.spec.ts "keeps files staged by getDiff but never checkpointed when restoring", "refuses to restore when an untracked directory blocks a checkpointed file", "refuses to restore when an untracked file blocks a checkpointed directory".
\* Not modeled: excludes and ignore patterns (excluded files never enter a commit or the clean set), nested repos, branch layout, message rewind, file content (an equal-path overwrite only reverts content, so the model refuses on it but no deletion can follow).
\* Cost: TLC runs each cfg in under 3 seconds; the base cfg explores 512 distinct states.
\* Review ratchet (PR #2855 round 1): 1 covered, 2 added, 0 gap. Covered: staged-but-uncheckpointed additions (discussion_r4807632876) - the invariant already expressed it; the fix is code and test side. Added: untracked paths blocking a target write (discussion_r4807632861) - Blocks, RefusalRule, nonempty targets, BlockerClean cfg. Added: tracked tracks the restore target (discussion_r4807632871) - Restore sets tracked' to the target tree.
\* Review ratchet (PR #2855 round 2): 1 covered, 2 added, 1 gap. Covered: the equal-path regression evidence (review body, discussion_r4807632876 thread) - Blocks already treats equal paths as blocking. Added: Create rejects paths that clash with a file on disk (discussion_r4809135796) - the filesystem cannot hold both, so Commit cannot record an impossible tree. Added: Restore writes the target tree back to disk (discussion_r4809135799) - disk' = (disk \ del) \cup t. Gap: case-insensitive path identity (discussion_r4809135806) - the existence model has no case dimension; folding is a code-side comparison rule carried by a regression test, so the spec notes it rather than expressing it.

CONSTANTS Files,                    \* file paths in the workspace
          DeletionRule(_, _, _),    \* the deletion set a restore computes; overridden per cfg
          RefusalRule(_, _, _)      \* TRUE when the restore may proceed; overridden per cfg

VARIABLES disk,                     \* files present in the workspace
          tracked,                  \* files in the shadow repo HEAD tree (last checkpoint commit)
          history,                  \* the trees checkpoint commits have recorded
          deleted                   \* files a restore has removed from the workspace, cumulative

everTracked == UNION history        \* files that ANY checkpoint commit recorded

\* A path strictly prefixes another when it names a parent directory of it.
\* This domain holds exactly one such pair.
StrictPrefix(p, q) == p = "a" /\ q = "a/u.txt"

\* An untracked file f blocks the target tree when git must write over the
\* path f itself, inside f, or over a directory f sits in.
Blocks(f, tgt) == \E t \in tgt :
    \/ f = t
    \/ StrictPrefix(f, t)
    \/ StrictPrefix(t, f)

\* The bound rule: reset --hard deletes tracked files the target tree does not hold.
BoundDeletion(dsk, trkd, tgt) == (dsk \cap trkd) \ tgt

\* The sabotage rule: git clean -f -d -f deletes every workspace file the target does not hold.
BlindDeletion(dsk, trkd, tgt) == dsk \ tgt

\* The sabotage rule: a restore that ignores blocking paths and lets git delete them.
ForceDeletion(dsk, trkd, tgt) == ((dsk \cap trkd) \ tgt)
    \cup {f \in dsk \ trkd : Blocks(f, tgt)}

\* The bound rule: the restore refuses to run while an untracked path blocks the target tree.
RefuseOnClash(dsk, trkd, tgt) == \A f \in dsk \ trkd : ~Blocks(f, tgt)

\* The sabotage rule: the restore never refuses, whatever blocks the target tree.
NeverRefuse(dsk, trkd, tgt) == TRUE

\* Any file may appear on disk outside a checkpointed turn, but a filesystem
\* cannot hold a file and a path under it at the same time, so Create rejects
\* a path that clashes with a file already on disk.
Create(f) ==
    /\ f \in Files
    /\ f \notin disk
    /\ ~(\E g \in disk : Blocks(f, {g}))
    /\ disk' = disk \cup {f}
    /\ UNCHANGED <<tracked, history, deleted>>

\* saveCheckpoint: git add . + commit. The new HEAD tree is the current disk.
Commit ==
    /\ disk # tracked
    /\ tracked' = disk
    /\ history' = history \cup {disk}
    /\ UNCHANGED <<disk, deleted>>

\* Restore to the base tree or to a tree a checkpoint recorded. The restore
\* refuses when an untracked path blocks the target tree, so it never deletes
\* one. HEAD moves to the target, so tracked becomes the target tree
\* (discussion_r4807632871); a later restore then keeps a recreated file.
\* The hard reset also writes the target tree back to disk, so disk gains
\* the target files (discussion_r4809135799) and keeps unrelated untracked files.
Restore(t) ==
    /\ t \in history \cup {{}}
    /\ RefusalRule(disk, tracked, t)
    /\ LET del == DeletionRule(disk, tracked, t)
       IN /\ disk' = (disk \ del) \cup t
          /\ deleted' = deleted \cup del
          /\ tracked' = t
          /\ UNCHANGED <<history>>

Next ==
    \/ (\E f \in Files : Create(f))
    \/ Commit
    \/ (\E t \in history \cup {{}} : Restore(t))
    \/ UNCHANGED <<disk, tracked, history, deleted>>

vars == <<disk, tracked, history, deleted>>

Init ==
    /\ disk = {}
    /\ tracked = {}
    /\ history = {}
    /\ deleted = {}

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ disk \subseteq Files
    /\ tracked \subseteq Files
    /\ deleted \subseteq Files
    /\ history \subseteq SUBSET Files

\* Safety: a restore deletes only files some checkpoint commit recorded.
RestoreOnlyDeletesKnown == deleted \subseteq everTracked

====
