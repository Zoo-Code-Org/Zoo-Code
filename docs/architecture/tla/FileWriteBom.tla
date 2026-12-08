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
(* Failure 5: the restore replaces bytes an external writer put on disk between
its read and its write. *)
(* Invariants: NoPhantomBomUserEdit and BomPersistedOnDisk cover Failures 1 and
2; NoUtf8MarkOnOtherEncoding covers Failure 3; NoLostBody and
RestoreFailureReported cover Failure 4; NoStaleOverwrite covers Failure 5. *)
(* Model: the editor document text never carries a mark, because update strips
all marks, so the editor mark input is fixed at 0 and the report reduces to
the staged mark and the body difference. A document save keeps a detected mark
on an existing file and writes none on a new file; a UTF-16 or UTF-32 document
keeps its own mark. The fixed restore adds the UTF-8 mark only to a UTF-8
document, writes beside the target and renames, and keeps the newer bytes when a
writer raced it. restoreOutcome is the environment input: the temp write lands,
the write fails, or another writer replaces the file between the read and the
rename. The model treats a racing writer as always detected by the read-back
compare; the code narrows that window but cannot close it without an OS lock.
All invariants are post-save claims, so saved gates them; the pre-save state
models the disk before the write. *)
(* Oracles: VS Code save semantics, the strip helpers, the patch formatter, the
rename, the read-back compare and the exclusive temp create are not copied. The
model checks the report decision, the persisted mark, the kept encoding, the
surviving body and the reported failure. The temp-name namespace is outside the
model; the `wx` flag is pinned by its unit test. The direct save path
(write_to_file with preventFocusDisruption) writes the string with fs.writeFile
in utf-8, which keeps a leading mark; it is an oracle here. *)
(* Simplify: saved gates the pre-save states because every invariant is a
post-save claim. existed and preBom stay: a new file and an existing unmarked
file drop a staged mark for different reasons. encoding stays: it decides the
mark bytes. restoreOutcome stays: it is the only input that separates the three
restore outcomes. No variable removed. *)
(* Sabotage NoBomNormalize replaces the report decision with the raw compare that
the unfixed code used. Sabotage NoBomRestore replaces the persisted mark with
the save-only value. Sabotage NoEncodingScope makes the restore ignore the
document encoding. Sabotage TruncatingRestore drops the body on a failed write.
Sabotage SilentRestoreFailure hides the failure from the write result. Sabotage
StaleRestoreOverwrite publishes the read snapshot over newer bytes. Each must
fail its named invariant only. *)
(* Cost: 7 configs, 22 s total on one agent. Findings: the first base run failed
BomPersistedOnDisk on a pre-save initial state (new file, staged mark); the
invariants are post-save claims, so saved gates them. Every sabotage run fails
its named invariant only. The counterexamples replay as the red unit and
property tests in DiffViewProvider.spec.ts, which failed on the unfixed code and
pass after the fix. *)
(* Results: FileWriteBom.cfg passes over 216 distinct states. The six sabotage
configs fail as required and each names one invariant. Ratchet from PR #2908
round 1: 1 covered (the restore runs after the save), 3 added (encoding scope,
failure-safe body plus reported failure, external-writer race), 3 gap (the exact
patch text, because the model carries the report decision; the residual
read-back-to-rename window, because the model treats a racing writer as always
detected; the planted temp path, because the model has no file namespace). *)
EXTENDS Naturals

CONSTANTS CompareReports(_, _)      \* the save reports a user edit over (staged mark, body difference)
CONSTANTS MarkAfterSave(_, _, _, _, _)
    \* the mark on disk over (staged mark, file existed, pre mark, encoding,
    \* restore outcome)
CONSTANTS BodyAfterRestore(_)       \* the saved body survives the restore over (outcome)
CONSTANTS FailureReported(_)        \* the write result reports the restore over (outcome)
CONSTANTS NewerBytesKept(_)         \* the newer bytes survive the restore over (outcome)

VARIABLES stagedMark, existed, preBom, bodyDiff, encoding, restoreOutcome,
          diskMark, reported, saved, bodyIntact, restoreReported, newerBytesKept

vars == <<stagedMark, existed, preBom, bodyDiff, encoding, restoreOutcome,
          diskMark, reported, saved, bodyIntact, restoreReported, newerBytesKept>>

FixedCompare(marked, bodyDifference) == IF bodyDifference = 1 THEN 1 ELSE 0
RawCompare(marked, bodyDifference) == IF bodyDifference = 1 \/ marked = 1 THEN 1 ELSE 0

\* The fixed restore: a UTF-16 file keeps its own mark, an existing marked file
\* keeps its mark through the save, and a UTF-8 document gains the staged mark
\* only when the restore write lands.
FixedMark(staged, existing, pre, enc, outcome) ==
    IF enc /= "utf8" THEN enc    \* a UTF-16 or UTF-32 file keeps its own mark
    ELSE IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE IF staged = 1 /\ outcome = "ok" THEN "utf8"
    ELSE "none"

BlindMark(staged, existing, pre, enc, outcome) ==
    IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE IF staged = 1 /\ outcome = "ok" THEN "utf8"
    ELSE "none"

SaveOnlyMark(staged, existing, pre, enc, outcome) ==
    IF enc /= "utf8" THEN enc
    ELSE IF existing = 1 /\ pre = 1 THEN "utf8"
    ELSE "none"

FixedBody(outcome) == 1
TruncatedBody(outcome) == IF outcome = "fails" THEN 0 ELSE 1

FixedFailureReported(outcome) == IF outcome = "ok" THEN 0 ELSE 1
SilentFailureReported(outcome) == 0

FixedNewer(outcome) == IF outcome = "raced" THEN 1 ELSE 0
OverwrittenNewer(outcome) == 0

Init ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encoding \in {"utf8", "utf16", "utf32"}
    /\ restoreOutcome \in {"ok", "fails", "raced"}
    /\ preBom = 1 => existed = 1    \* a new file carries no pre-existing mark
    /\ diskMark = IF preBom = 1 THEN encoding ELSE "none"
    /\ reported = 0
    /\ saved = 0
    /\ bodyIntact = 1
    /\ restoreReported = 0
    /\ newerBytesKept = 0

SaveWrite ==
    /\ reported' = CompareReports(stagedMark, bodyDiff)
    /\ diskMark' = MarkAfterSave(stagedMark, existed, preBom, encoding, restoreOutcome)
    /\ bodyIntact' = BodyAfterRestore(restoreOutcome)
    /\ restoreReported' = FailureReported(restoreOutcome)
    /\ newerBytesKept' = NewerBytesKept(restoreOutcome)
    /\ saved' = 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encoding, restoreOutcome>>

Spec == Init /\ [][SaveWrite]_vars

TypeOK ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encoding \in {"utf8", "utf16", "utf32"}
    /\ restoreOutcome \in {"ok", "fails", "raced"}
    /\ diskMark \in {"none", "utf8", "utf16", "utf32"}
    /\ reported \in {0, 1}
    /\ saved \in {0, 1}
    /\ bodyIntact \in {0, 1}
    /\ restoreReported \in {0, 1}
    /\ newerBytesKept \in {0, 1}

NoPhantomBomUserEdit == saved = 1 => (reported = 1 => bodyDiff = 1)

\* A staged mark reaches the persisted bytes unless the restore itself failed.
BomPersistedOnDisk == saved = 1 => (stagedMark = 1 /\ restoreOutcome = "ok" => diskMark /= "none")

\* A UTF-16 or UTF-32 document never takes the UTF-8 mark.
NoUtf8MarkOnOtherEncoding == saved = 1 => (encoding /= "utf8" => diskMark /= "utf8")

\* A failed restore never damages the saved body.
NoLostBody == saved = 1 => bodyIntact = 1

\* A restore that did not land says so in the write result.
RestoreFailureReported == saved = 1 => (restoreOutcome /= "ok" => restoreReported = 1)

\* A raced restore keeps the bytes the other writer put on disk.
NoStaleOverwrite == saved = 1 => (restoreOutcome = "raced" => newerBytesKept = 1)
=============================================================================
