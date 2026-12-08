---------------------------- MODULE FileWriteBom ----------------------------
(* Sources: the staged content a write tool hands DiffViewProvider. It is the
apply_diff constructNewFileContent output and the write_to_file model content,
stored as newContent in DiffViewProvider.update and DiffViewProvider.saveDirectly.
Sinks: the user-edit report, the persisted file bytes and the write result, in
DiffViewProvider.saveChanges and DiffViewProvider.pushToolWriteResult. *)
(* Failure 1: a write whose staged content and editor content differ only by a
byte-order mark is reported to the model as a user edit of line 1. *)
(* Failure 2: a file written from staged content that begins with a
byte-order mark is persisted without it. *)
(* Failure 3: the mark restore writes a UTF-8 mark in front of a UTF-16 file and
corrupts the saved bytes. *)
(* Failure 4: the restore writes in place, so a failed write truncates the saved
body, and the write result still reads as a success. *)
(* Failure 5: the restore publishes its read snapshot after a compare that saw a
newer body, so it replaces an edit the writer already made. *)
(* Invariants: NoPhantomBomUserEdit and BomPersistedOnDisk cover Failures 1 and
2; NoUtf8MarkOnOtherEncoding covers Failure 3; NoLostBody and
RestoreFailureReported cover Failure 4; ObservedChangeKept covers Failure 5. *)
(* Model: the editor document text never carries a mark, because update strips
all marks, so the editor mark input is fixed at 0 and the report reduces to
the staged mark and the body difference. A document save keeps a detected mark
on an existing file and writes none on a new file; a UTF-16 or UTF-32 document
keeps its own mark. The restore is three separate steps: COMPARE reads the
target, EXTERNAL lets another writer replace it, RENAME swaps the temp file in.
The model runs every order of the three, so a writer that lands between the
compare and the rename is a reachable state, not an assumption. All invariants
are post-save claims, so saved gates them; the pre-save state models the disk
before the write. *)
(* Oracles: VS Code save semantics, the strip helpers, the patch formatter, the
rename, the read-back compare and the exclusive temp create are not copied. The
model checks the report decision, the persisted mark, the kept encoding, the
surviving body, the reported failure and the compare gate. The temp-name
namespace is outside the model; the `wx` flag is pinned by its unit test. The
direct save path (write_to_file with preventFocusDisruption) writes the string
with fs.writeFile in utf-8, which keeps a leading mark; it is an oracle here. *)
(* Simplify: saved gates the pre-save states because every invariant is a
post-save claim. existed and preBom stay: a new file and an existing unmarked
file drop a staged mark for different reasons. encoding stays: it decides the
mark bytes. compare and external stay: they are the two inputs of the race the
model must interleave. No variable removed. *)
(* Sabotage NoBomNormalize replaces the report decision with the raw compare that
the unfixed code used. Sabotage NoBomRestore replaces the persisted mark with
the save-only value. Sabotage NoEncodingScope makes the restore ignore the
document encoding. Sabotage TruncatingRestore drops the body on a failed write.
Sabotage SilentRestoreFailure hides the failure from the write result. Sabotage
BlindRename renames after a compare that saw a newer body. Each must fail its
named invariant only. *)
(* Cost: 7 configs, 12 s total on one agent. Findings: an earlier version fused
the external write into the save step, so the model could not express a write
that lands after the compare and before the rename; the separate actions below
fix that, and a probe run of a NoLatePublish invariant fails, which proves the
late-write window is reachable and not an assumption. Every sabotage run fails
its named invariant only. The counterexamples replay as the red unit and
property tests in DiffViewProvider.spec.ts, which failed on the unfixed code
and pass after the fix. *)
(* Results: FileWriteBom.cfg passes over 140 distinct states. Each sabotage
config runs twice: its named invariant alone fails, and the other six together
pass over every reachable state. That is the isolation proof, not a single
counterexample trace, because TLC stops at the first violation. The base run also
reaches the state where a rename publishes after a late external write (the
window between the last compare and the rename), so the header names it as the
bounded hazard and does not claim it is closed.
Ratchet over all eight review findings on PR #2908: 1 covered, 4 added, 3 gap.
- covered (1): the restore runs after the document save.
- added (4): the encoding scope (NoUtf8MarkOnOtherEncoding); the failure-safe
  body (NoLostBody); the reported failure (RestoreFailureReported); the compare
  gate before the rename and the external-writer order (ObservedChangeKept
  over the three actions).
- gap (3): the exact patch text, because the model carries the report decision
  and not the patch; the planted temp path, because the model has no file
  namespace; the permission bits, because the model has no file mode. Each gap
  is pinned by a unit test instead. The per-attempt recheck needs no separate
  item: DoCompare carries it, and the unit test pins the loop. *)
EXTENDS Naturals

CONSTANTS CompareReports(_, _)      \* the save reports a user edit over (staged mark, body difference)
CONSTANTS MarkAfterSave(_, _, _, _)     \* the save's own mark over (staged mark, file existed, pre mark, encoding)
CONSTANTS BodyAfterRestore(_)       \* the saved body survives a failed rename over (rename result)
CONSTANTS FailureReported(_)        \* the write result reports the restore over (rename result)
CONSTANTS RenameAllowed(_)          \* the rename runs over (compare result)
CONSTANTS PublishesMark(_)          \* the rename publishes the mark over (compare result)

VARIABLES stagedMark, existed, preBom, bodyDiff, encoding, compare, external,
          renameResult, diskMark, reported, saved, bodyIntact, restoreReported,
          renamed, newerBytesKept

vars == <<stagedMark, existed, preBom, bodyDiff, encoding, compare, external,
          renameResult, diskMark, reported, saved, bodyIntact, restoreReported,
          renamed, newerBytesKept>>

FixedCompare(marked, bodyDifference) == IF bodyDifference = 1 THEN 1 ELSE 0
RawCompare(marked, bodyDifference) == IF bodyDifference = 1 \/ marked = 1 THEN 1 ELSE 0

\* The save persists only what it detects: a UTF-16 or UTF-32 file keeps its own
\* mark, and an existing marked file keeps it through the save.
FixedMark(staged, existing, pre, enc) ==
    IF enc /= "utf8" THEN enc
    ELSE IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE "none"

\* Sabotage: a restore that ignores the encoding and the file's own mark.
BlindMark(staged, existing, pre, enc) ==
    IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE IF staged = 1 THEN "utf8"
    ELSE "none"

FixedBody(rename) == 1
TruncatedBody(rename) == IF rename = "fails" THEN 0 ELSE 1

FixedFailureReported(rename) == IF rename = "fails" THEN 1 ELSE 0
SilentFailureReported(rename) == 0

FixedRenameAllowed(seen) == seen = "fresh"
BlindRenameAllowed(seen) == TRUE

FixedPublishes(seen) == TRUE
NeverPublishes(seen) == FALSE

Init ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encoding \in {"utf8", "utf16", "utf32"}
    /\ preBom = 1 => existed = 1    \* a new file carries no pre-existing mark
    /\ diskMark = IF preBom = 1 THEN encoding ELSE "none"
    /\ compare = "unread"
    /\ external = "none"
    /\ renameResult = "none"
    /\ reported = 0
    /\ saved = 0
    /\ bodyIntact = 1
    /\ restoreReported = 0
    /\ renamed = 0
    /\ newerBytesKept = 0

\* The document save. The restore has not run yet.
SaveWrite ==
    /\ saved = 0
    /\ reported' = CompareReports(stagedMark, bodyDiff)
    /\ diskMark' = MarkAfterSave(stagedMark, existed, preBom, encoding)
    /\ saved' = 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   external, renameResult, bodyIntact, restoreReported, renamed,
                   newerBytesKept>>

\* Another writer replaces the file before the compare reads it.
ExternalEarly ==
    /\ saved = 1
    /\ external = "none"
    /\ compare = "unread"
    /\ external' = "early"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   renameResult, diskMark, reported, saved, bodyIntact,
                   restoreReported, renamed, newerBytesKept>>

\* Another writer replaces the file after the compare saw it fresh.
ExternalLate ==
    /\ compare = "fresh"
    /\ external = "none"
    /\ external' = "late"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   renameResult, diskMark, reported, saved, bodyIntact,
                   restoreReported, renamed, newerBytesKept>>

\* The compare reads the target. A write that already landed stops the restore
\* here: the save keeps the newer body and the write result reports the change.
DoCompare ==
    /\ saved = 1
    /\ compare = "unread"
    /\ stagedMark = 1
    /\ encoding = "utf8"
    /\ diskMark = "none"
    /\ compare' = IF external = "early" THEN "stale" ELSE "fresh"
    /\ restoreReported' = IF external = "early" THEN 1 ELSE 0
    /\ newerBytesKept' = IF external = "early" THEN 1 ELSE 0
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, external,
                   renameResult, diskMark, reported, saved, bodyIntact, renamed>>

\* The rename swaps the temp file in. The attempt either lands or fails.
DoRename ==
    /\ RenameAllowed(compare) = TRUE
    /\ compare /= "unread"
    /\ renamed = 0
    /\ renameResult' \in {"ok", "fails"}
    /\ renamed' = 1
    /\ diskMark' = IF renameResult' = "ok" /\ PublishesMark(compare) THEN "utf8" ELSE diskMark
    /\ bodyIntact' = BodyAfterRestore(renameResult')
    /\ restoreReported' = (IF compare = "stale" THEN 1 ELSE FailureReported(renameResult'))
    /\ newerBytesKept' = IF renameResult' = "ok" /\ external = "late" THEN 0 ELSE 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   external, reported, saved>>

Spec == Init /\ [][SaveWrite \/ ExternalEarly \/ ExternalLate \/ DoCompare \/
                 DoRename]_vars

TypeOK ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encoding \in {"utf8", "utf16", "utf32"}
    /\ compare \in {"unread", "fresh", "stale"}
    /\ external \in {"none", "early", "late"}
    /\ renameResult \in {"none", "ok", "fails"}
    /\ diskMark \in {"none", "utf8", "utf16", "utf32"}
    /\ reported \in {0, 1}
    /\ saved \in {0, 1}
    /\ bodyIntact \in {0, 1}
    /\ restoreReported \in {0, 1}
    /\ renamed \in {0, 1}
    /\ newerBytesKept \in {0, 1}

NoPhantomBomUserEdit == saved = 1 => (reported = 1 => bodyDiff = 1)

\* A staged mark reaches the persisted bytes when the rename lands.
BomPersistedOnDisk == saved = 1 => (stagedMark = 1 /\ renameResult = "ok" => diskMark /= "none")

\* A UTF-16 or UTF-32 document never takes the UTF-8 mark.
NoUtf8MarkOnOtherEncoding == saved = 1 => (encoding /= "utf8" => diskMark /= "utf8")

\* A failed rename never damages the saved body.
NoLostBody == saved = 1 => bodyIntact = 1

\* A restore that did not land says so in the write result.
RestoreFailureReported ==
    saved = 1 => ((compare = "stale" \/ renameResult = "fails") => restoreReported = 1)

\* A compare that saw a newer body stops the restore and keeps that body.
ObservedChangeKept == saved = 1 => (compare = "stale" => renamed = 0 /\ newerBytesKept = 1)
=============================================================================
