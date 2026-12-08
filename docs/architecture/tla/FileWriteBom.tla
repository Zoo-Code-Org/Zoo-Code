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
2; NoUtf8MarkOnOtherEncoding covers Failure 3; NoLostBody covers Failure 4, and
BomPersistedOnDisk also covers the reported failure that Failure 4 needs;
ObservedChangeKept covers Failure 5. *)
(* Model: the editor document text never carries a mark, because update strips
all marks, so the editor mark input is fixed at 0 and the report reduces to the
staged mark and the body difference. A document save keeps a detected mark on
an existing file and writes none on a new file; a UTF-16 or UTF-32 document
keeps its own mark. readMark is the byte check the restore performs: does the
saved byte stream start with EF BB BF. A UTF-16 file answers 0, because its
bytes start with FF FE, so only the encoding gate keeps the restore away from
it. The restore is three separate steps: COMPARE reads the target, EXTERNAL
lets another writer replace it, RENAME swaps the temp file in. Every order
runs, so a writer that lands between the compare and the rename is a reachable
state. writeComplete marks the end of the whole write: the save completes at
once when no restore is needed, and the restore completes it otherwise. At that
point the staged mark is on disk or the missed restore is reported. *)
(* Oracles: VS Code save semantics, the strip helpers, the patch formatter, the
rename, the read-back compare and the exclusive temp create are not copied. The
model checks the report decision, the persisted mark, the kept encoding, the
surviving body, the reported failure and the compare gate. The temp-name
namespace is outside the model; the `wx` flag is pinned by its unit test. The
direct save path (write_to_file with preventFocusDisruption) writes the string
with fs.writeFile in utf-8, which keeps a leading mark; it is an oracle here. *)
(* Simplify: saved gates the pre-save states because every invariant is a
post-save claim. existed and preBom stay: a new file and an existing unmarked
file drop a staged mark for different reasons. encoding stays: it is the reader
of the document encoding. readMark stays: it is the byte check the code runs.
compare and external stay: they are the two inputs of the race. writeComplete
stays: it separates a write that finished from a restore still in flight. No
variable removed. *)
(* Sabotage NoBomNormalize replaces the report decision with the raw compare that
the unfixed code used. Sabotage NoBomRestore completes the save without running
the restore. Sabotage NoEncodingScope drops the encoding gate and lets the
restore read and replace a UTF-16 file. Sabotage TruncatingRestore drops the
body on a failed write. Sabotage SilentRestoreFailure hides the failure from
the write result, which the completion claim then catches. Sabotage BlindRename renames after a compare that saw a newer
body. Each must fail its named invariant only. *)
(* Cost: 7 configs, 10.5 s total on one agent. Findings: an earlier version fused
the external write into the save step, so the model could not express a write
that lands after the compare and before the rename; the separate actions fix
that, and a probe run of a NoLatePublish invariant fails, which proves the
late-write window is reachable and not an assumption. An earlier version also
blocked the restore on the mark guard before the encoding gate, so the encoding
sabotage corrupted the save instead of the restore; readMark plus
RestoreEligible separates the two readers. Every sabotage run fails its named
invariant only. *)
(* Results: FileWriteBom.cfg passes over 140 distinct states. Each sabotage
config runs twice: its named invariant alone fails, and the other five together
pass over every reachable state. That is the isolation proof, not a single
counterexample trace, because TLC stops at the first violation. The base run
also reaches the state where a rename publishes after a late external write
(the window between the last compare and the rename), so the header names it as
the bounded hazard and does not claim it is closed. The completion claim is a
safety claim: it holds in every state where writeComplete = 1. A model edit that
deletes the compare action stalls the write instead of completing it, and a
safety invariant can not reject a run that never arrives; the modelled "skip"
is SkipsRestore, which completes the write and fails the claim.
Ratchet over all twelve review findings on PR #2908: 1 covered, 7 added, 4 gap.
- covered (1): the restore runs after the document save.
- added (5): the encoding gate (NoUtf8MarkOnOtherEncoding); the failure-safe
  body (NoLostBody); the reported failure, carried by the completion claim
  (BomPersistedOnDisk: a completed write has the mark or reports why not); the
  compare gate and the external-writer order (ObservedChangeKept); the
  completion claim itself (writeComplete); the separate encoding gate, so the
  encoding sabotage exercises the restore and not the save (RestoreEligible
  over readMark).
- gap (4): the exact patch text, because the model carries the report decision
  and not the patch; the planted temp path, because the model has no file
  namespace; the permission bits, because the model has no file mode; the
  per-attempt recheck, because the model has one compare and no retry loop.
  Each gap is pinned by a unit test. *)
EXTENDS Naturals

CONSTANTS CompareReports(_, _)      \* the save reports a user edit over (staged mark, body difference)
CONSTANTS MarkAfterSave(_, _, _, _)     \* the save's own mark over (staged mark, file existed, pre mark, encoding)
CONSTANTS BodyAfterRestore(_)       \* the saved body survives a failed rename over (rename result)
CONSTANTS FailureReported(_)        \* the write result reports the restore over (rename result)
CONSTANTS RenameAllowed(_)          \* the rename runs over (compare result)
CONSTANTS RestoreEligible(_)        \* the restore runs over (document encoding)
CONSTANTS SkipsRestore(_, _)        \* the save skips the restore over (staged mark, encoding)

VARIABLES stagedMark, existed, preBom, bodyDiff, encoding, compare, external,
          renameResult, readMark, diskMark, reported, saved, bodyIntact,
          restoreReported, renamed, newerBytesKept, writeComplete

vars == <<stagedMark, existed, preBom, bodyDiff, encoding, compare, external,
          renameResult, readMark, diskMark, reported, saved, bodyIntact,
          restoreReported, renamed, newerBytesKept, writeComplete>>

FixedCompare(marked, bodyDifference) == IF bodyDifference = 1 THEN 1 ELSE 0
RawCompare(marked, bodyDifference) == IF bodyDifference = 1 \/ marked = 1 THEN 1 ELSE 0

\* The save persists only what it detects: a UTF-16 or UTF-32 file keeps its own
\* mark, and an existing marked file keeps it through the save.
FixedMark(staged, existing, pre, enc) ==
    IF enc /= "utf8" THEN enc
    ELSE IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE "none"

FixedBody(rename) == 1
TruncatedBody(rename) == IF rename = "fails" THEN 0 ELSE 1

FixedFailureReported(rename) == IF rename = "fails" THEN 1 ELSE 0
SilentFailureReported(rename) == 0

FixedRenameAllowed(seen) == seen = "fresh"
BlindRenameAllowed(seen) == TRUE

\* The encoding gate: only a UTF-8 document takes the UTF-8 mark.
FixedEligible(enc) == enc = "utf8"
BlindEligible(enc) == TRUE

FixedSkips(staged, enc) == FALSE
AlwaysSkips(staged, enc) == TRUE

\* A staged mark on a UTF-8 document whose bytes lack EF BB BF needs the restore.
Needs(staged, enc, read) == staged = 1 /\ RestoreEligible(enc) = TRUE /\ read = 0

Init ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encoding \in {"utf8", "utf16", "utf32"}
    /\ preBom = 1 => existed = 1    \* a new file carries no pre-existing mark
    /\ diskMark = IF preBom = 1 THEN encoding ELSE "none"
    /\ readMark = IF diskMark = "utf8" THEN 1 ELSE 0
    /\ compare = "unread"
    /\ external = "none"
    /\ renameResult = "none"
    /\ reported = 0
    /\ saved = 0
    /\ bodyIntact = 1
    /\ restoreReported = 0
    /\ renamed = 0
    /\ newerBytesKept = 0
    /\ writeComplete = 0

\* The document save. It completes at once unless the restore has work to do.
SaveWrite ==
    /\ saved = 0
    /\ reported' = CompareReports(stagedMark, bodyDiff)
    /\ diskMark' = MarkAfterSave(stagedMark, existed, preBom, encoding)
    /\ readMark' = IF diskMark' = "utf8" THEN 1 ELSE 0
    /\ writeComplete' =
        IF Needs(stagedMark, encoding, readMark') /\ ~SkipsRestore(stagedMark, encoding)
        THEN 0 ELSE 1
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
                   renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   restoreReported, renamed, newerBytesKept, writeComplete>>

\* Another writer replaces the file after the compare saw it fresh.
ExternalLate ==
    /\ compare = "fresh"
    /\ external = "none"
    /\ external' = "late"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   restoreReported, renamed, newerBytesKept, writeComplete>>

\* The compare reads the target. A write that already landed stops the restore
\* here: the save keeps the newer body, reports the change and completes.
DoCompare ==
    /\ saved = 1
    /\ writeComplete = 0
    /\ compare = "unread"
    /\ compare' = IF external = "early" THEN "stale" ELSE "fresh"
    /\ writeComplete' = IF external = "early" THEN 1 ELSE 0
    /\ restoreReported' = IF external = "early" THEN 1 ELSE 0
    /\ newerBytesKept' = IF external = "early" THEN 1 ELSE 0
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, external,
                   renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   renamed>>

\* The rename swaps the temp file in and completes the write. It either lands or
\* fails.
DoRename ==
    /\ RenameAllowed(compare) = TRUE
    /\ compare /= "unread"
    /\ renamed = 0
    /\ renameResult' \in {"ok", "fails"}
    /\ renamed' = 1
    /\ writeComplete' = 1
    /\ diskMark' = IF renameResult' = "ok" THEN "utf8" ELSE diskMark
    /\ bodyIntact' = BodyAfterRestore(renameResult')
    /\ restoreReported' = IF compare = "stale" THEN 1 ELSE FailureReported(renameResult')
    /\ newerBytesKept' = IF renameResult' = "ok" /\ external = "late" THEN 0 ELSE 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, compare,
                   external, readMark, reported, saved>>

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
    /\ readMark \in {0, 1}
    /\ diskMark \in {"none", "utf8", "utf16", "utf32"}
    /\ reported \in {0, 1}
    /\ saved \in {0, 1}
    /\ bodyIntact \in {0, 1}
    /\ restoreReported \in {0, 1}
    /\ renamed \in {0, 1}
    /\ newerBytesKept \in {0, 1}
    /\ writeComplete \in {0, 1}

NoPhantomBomUserEdit == saved = 1 => (reported = 1 => bodyDiff = 1)

\* At completion a needed restore put the mark on disk, or the write result says
\* it did not.
BomPersistedOnDisk ==
    writeComplete = 1 => (Needs(stagedMark, encoding, readMark) => (diskMark /= "none" \/ restoreReported = 1))

\* A UTF-16 or UTF-32 document never takes the UTF-8 mark.
NoUtf8MarkOnOtherEncoding == writeComplete = 1 => (encoding /= "utf8" => diskMark /= "utf8")

\* A failed rename never damages the saved body.
NoLostBody == saved = 1 => bodyIntact = 1

\* A compare that saw a newer body stops the restore and keeps that body.
ObservedChangeKept == saved = 1 => (compare = "stale" => renamed = 0 /\ newerBytesKept = 1)
=============================================================================
