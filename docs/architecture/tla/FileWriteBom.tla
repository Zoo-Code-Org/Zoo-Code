---------------------------- MODULE FileWriteBom ----------------------------
(* Sources: the staged content a write tool hands DiffViewProvider. It is the
apply_diff constructNewFileContent output and the write_to_file model content,
stored as newContent in DiffViewProvider.update and DiffViewProvider.saveDirectly.
Sinks: the user-edit report, the persisted file bytes and the write result, in
DiffViewProvider.saveChanges and DiffViewProvider.pushToolWriteResult. *)
(* Failures: 1 a mark-only difference reads as a line-1 user edit; 2 a staged
mark is not persisted; 3 a UTF-8 mark corrupts a UTF-16 file; 4 an in-place
restore truncates the body and still reads as a success; 5 the restore replaces
a newer body it never published; 6 a rename retry reuses the first compare or
ignores a write that landed before its new compare, so it replaces that write;
7 a reader of the encoding setting does not see its default, so a staged mark
on a document with no setting is never restored. The base run covers it. *)
(* Invariants: NoPhantomBomUserEdit and BomPersistedOnDisk cover Failures 1 and
2; NoUtf8MarkOnOtherEncoding covers Failure 3; NoLostBody covers Failure 4;
BomPersistedOnDisk also covers the reported failure of Failure 4 and Failure 7;
ObservedChangeKept covers Failures 5 and 6. *)
(* Model: the editor document text never carries a mark, because update strips
all marks, so the editor mark input is fixed at 0 and the report reduces to the
staged mark and the body difference. encodingSetting is the document encoding
setting, and EncodingOf resolves its default once: an unset setting means utf8.
Both readers take the resolved value, the save mark (MarkAfterSave) and the
restore gate (RestoreEligible). readMark is the byte check the restore
performs: does the saved byte stream start with EF BB BF. A UTF-16 file
answers 0, because its bytes start with FF FE, so only the gate keeps the
restore away from it. The restore is three steps: COMPARE reads the target,
EXTERNAL replaces it, RENAME swaps the temp file in. Every order runs. A
transient failure starts attempt 1, and the loop compares again before the
next rename. retrySawChange records bytes that differ from the snapshot.
writeComplete marks the end of the write: the save completes at once when no
restore is needed, and the restore completes it otherwise. At that point the
staged mark is on disk or the miss is reported. *)
(* Oracles: VS Code save semantics, the strip helpers, the patch formatter, the
rename, the read-back compare and the exclusive temp create are not copied. The
temp-name namespace and the `wx` flag are outside the model, pinned by unit
tests. The direct save path (write_to_file with preventFocusDisruption) writes
the string with fs.writeFile in utf-8 and keeps a leading mark; it is an oracle. *)
(* Simplify: saved gates the pre-save states because every invariant is a
post-save claim. existed and preBom stay: a new file and an existing unmarked
file drop a staged mark for different reasons. encodingSetting and readMark stay:
two readers, the default and the byte check. compare, external and attempt stay:
the inputs of the race and the retry. writeComplete separates a finished write
from a restore in flight. retrySawChange records what the retry read. *)
(* Sabotage NoBomNormalize replaces the report decision with the raw compare the
unfixed code used. Sabotage NoBomRestore completes the save without running the
restore. Sabotage NoEncodingScope drops the encoding conjunct of the gate and
keeps the byte check, so the restore reads and replaces a UTF-16 file. Sabotage
TruncatingRestore drops the body on a failed write. Sabotage SilentRestoreFailure hides the failure from the
write result. Sabotage BlindRename renames after a compare that saw a newer
body. Sabotage StaleRetry renames on the retry without a new compare. Sabotage
LateRetry keeps a late write out of the retry compare. Each must fail its named
invariant only. *)
(* Cost: 9 configs, 20 s total. Findings: one version fused the external write
into the save step; another blocked the restore on the mark guard; another read
the gate in the completion claim, so a gate that never restored kept it green. *)
(* Results: FileWriteBom.cfg passes over 264 distinct states. Each sabotage
config runs twice: its named invariant alone fails, and the other five together
pass over every reachable state. That is the isolation proof, because TLC stops
at the first violation. The base run also reaches a rename that publishes after
a late external write (the last compare to rename window), so the header names
it as the bounded hazard and does not claim it is closed. The completion claim
is a safety claim: it holds where writeComplete = 1, and a model edit that
deletes the compare action stalls the write instead of completing it; the
modelled "skip" is SkipsRestore, which completes the write and fails the claim. *)
(* Ratchet over all seventeen review findings on PR #2908: 1 covered, 12 added,
4 gap.
- covered (1): the restore runs after the document save.
- added (12): the encoding gate; the failure-safe body (NoLostBody); the
  completion claim (BomPersistedOnDisk over writeComplete); the compare gate and
  the external order (ObservedChangeKept); the replaceable gate over the byte
  check (RestoreEligible); the setting resolved once before both readers
  (EncodingOf); the claim that never reads Needs or the gate (BomPersistedOnDisk);
  the retry read and its second compare (attempt, retrySawChange, StaleRetry,
  LateRetry).
- gap (4): the exact patch text (the model carries the decision); the planted
  temp path (no file namespace); the permission bits (no file mode); the
  baseline read, because the model reads the target once. The first three are
  pinned by unit tests. The fourth is a model limit, not a code path: a write
  before the read is in the snapshot, and the early case is its safe form. *)
EXTENDS Naturals

CONSTANTS CompareReports(_, _)      \* the save reports a user edit over (staged mark, body difference)
CONSTANTS MarkAfterSave(_, _, _, _)     \* the save's own mark over (staged mark, file existed, pre mark, encoding)
CONSTANTS BodyAfterRestore(_)       \* the saved body survives a failed rename over (rename result)
CONSTANTS FailureReported(_)        \* the write result reports the restore over (rename result)
CONSTANTS RenameAllowed(_)          \* the rename runs over (compare result)
CONSTANTS RestoreEligible(_, _)     \* the restore runs over (byte check, encoding setting)
CONSTANTS SkipsRestore(_, _)        \* the save skips the restore over (staged mark, encoding)
CONSTANTS RetryRechecks(_)          \* the retry compares again over (attempt)
CONSTANTS SeesLanded(_)             \* the compare treats the target as changed over (external write)

VARIABLES stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
          external, attempt, renameResult, readMark, diskMark, reported, saved,
          bodyIntact, restoreReported, renameRan, newerBytesKept, retrySawChange,
          writeComplete

vars == <<stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
          external, attempt, renameResult, readMark, diskMark, reported, saved,
          bodyIntact, restoreReported, renameRan, newerBytesKept, retrySawChange,
          writeComplete>>

\* The setting default: an unset document encoding means utf8.
EncodingOf(setting) == IF setting = "unset" THEN "utf8" ELSE setting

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

\* The gate reads the byte check and the resolved document encoding.
FixedEligible(read, enc) == read = 0 /\ enc = "utf8"
\* Sabotage: drop the encoding conjunct only, and keep the byte check.
BlindEligible(read, enc) == read = 0

FixedSkips(staged, enc) == FALSE
AlwaysSkips(staged, enc) == TRUE

FreshRetry(tries) == TRUE
StaleRetry(tries) == FALSE

\* A compare that reads different bytes stops the restore. Any landed write is
\* different bytes, on the first attempt and on the retry.
FixedSees(landed) == landed /= "none"
\* Sabotage: the retry compare keeps the late write out of its decision.
LateBlind(landed) == landed /= "none" /\ landed /= "late"

\* A staged mark on a UTF-8 document whose bytes lack EF BB BF needs the restore.
Needs(staged, read, enc) == staged = 1 /\ RestoreEligible(read, enc)

\* A transient failure on the first attempt starts the retry loop.
IsRetry(result, tries) == result = "fails" /\ tries = 0

Init ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encodingSetting \in {"unset", "utf8", "utf16", "utf32"}
    /\ preBom = 1 => existed = 1    \* a new file carries no pre-existing mark
    /\ diskMark = IF preBom = 1 THEN EncodingOf(encodingSetting) ELSE "none"
    /\ readMark = IF diskMark = "utf8" THEN 1 ELSE 0
    /\ compare = "unread"
    /\ external = "none"
    /\ attempt = 0
    /\ renameResult = "none"
    /\ reported = 0
    /\ saved = 0
    /\ bodyIntact = 1
    /\ restoreReported = 0
    /\ renameRan = 0
    /\ newerBytesKept = 0
    /\ retrySawChange = 0
    /\ writeComplete = 0

\* The document save. It completes at once unless the restore has work to do.
SaveWrite ==
    /\ saved = 0
    /\ reported' = CompareReports(stagedMark, bodyDiff)
    /\ diskMark' = MarkAfterSave(stagedMark, existed, preBom, EncodingOf(encodingSetting))
    /\ readMark' = IF diskMark' = "utf8" THEN 1 ELSE 0
    /\ writeComplete' =
        IF Needs(stagedMark, readMark', EncodingOf(encodingSetting))
           /\ ~SkipsRestore(stagedMark, EncodingOf(encodingSetting))
        THEN 0 ELSE 1
    /\ saved' = 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
                   external, attempt, renameResult, bodyIntact, restoreReported, renameRan,
                   newerBytesKept, retrySawChange>>

\* Another writer replaces the file before the compare reads it.
ExternalEarly ==
    /\ saved = 1
    /\ writeComplete = 0
    /\ external = "none"
    /\ compare = "unread"
    /\ external' = "early"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
                   attempt, renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   restoreReported, renameRan, newerBytesKept, retrySawChange, writeComplete>>

\* Another writer replaces the file after the compare saw it fresh.
ExternalLate ==
    /\ compare = "fresh"
    /\ external = "none"
    /\ external' = "late"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
                   attempt, renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   restoreReported, renameRan, newerBytesKept, retrySawChange, writeComplete>>

\* Another writer replaces the file during the delay before the retry compare.
ExternalRetry ==
    /\ attempt = 1
    /\ renameRan = 0
    /\ external = "none"
    /\ external' = "retry"
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, compare,
                   attempt, renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   restoreReported, renameRan, newerBytesKept, retrySawChange, writeComplete>>

\* The compare reads the target. A write that already landed stops the restore
\* here: the save keeps the newer body, reports the change and completes.
DoCompare ==
    /\ saved = 1
    /\ writeComplete = 0
    /\ compare = "unread"
    /\ compare' = IF SeesLanded(external) THEN "stale" ELSE "fresh"
    /\ writeComplete' = IF SeesLanded(external) THEN 1 ELSE 0
    /\ restoreReported' = IF SeesLanded(external) THEN 1 ELSE 0
    /\ newerBytesKept' = IF SeesLanded(external) THEN 1 ELSE 0
    /\ retrySawChange' = IF attempt = 1 /\ external /= "none" THEN 1 ELSE retrySawChange
    /\ attempt' = IF attempt = 1 THEN 2 ELSE attempt
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, external,
                   renameResult, readMark, diskMark, reported, saved, bodyIntact,
                   renameRan>>

\* The rename swaps the temp file in. It either lands or fails. A transient
\* failure on the first attempt goes back to the compare.
DoRename ==
    /\ RenameAllowed(compare) = TRUE
    /\ compare /= "unread"
    /\ renameRan = 0
    /\ renameResult' \in {"ok", "fails"}
    /\ renameRan' = IF IsRetry(renameResult', attempt) THEN 0 ELSE 1
    /\ writeComplete' = IF IsRetry(renameResult', attempt) THEN 0 ELSE 1
    /\ compare' = IF IsRetry(renameResult', attempt) /\ RetryRechecks(attempt) THEN "unread" ELSE compare
    /\ attempt' = IF IsRetry(renameResult', attempt) THEN 1 ELSE attempt
    /\ diskMark' = IF renameResult' = "ok" THEN "utf8" ELSE diskMark
    /\ bodyIntact' = BodyAfterRestore(renameResult')
    /\ restoreReported' =
        IF IsRetry(renameResult', attempt) THEN 0
        ELSE IF compare = "stale" THEN 1 ELSE FailureReported(renameResult')
    /\ newerBytesKept' =
        IF renameResult' = "ok" /\ external /= "none" THEN 0 ELSE 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff, encodingSetting, external,
                   readMark, reported, saved, retrySawChange>>

Spec == Init /\ [][SaveWrite \/ ExternalEarly \/ ExternalLate \/ ExternalRetry \/
                 DoCompare \/ DoRename]_vars

TypeOK ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ encodingSetting \in {"unset", "utf8", "utf16", "utf32"}
    /\ compare \in {"unread", "fresh", "stale"}
    /\ external \in {"none", "early", "late", "retry"}
    /\ attempt \in {0, 1, 2}
    /\ renameResult \in {"none", "ok", "fails"}
    /\ readMark \in {0, 1}
    /\ diskMark \in {"none", "utf8", "utf16", "utf32"}
    /\ reported \in {0, 1}
    /\ saved \in {0, 1}
    /\ bodyIntact \in {0, 1}
    /\ restoreReported \in {0, 1}
    /\ renameRan \in {0, 1}
    /\ newerBytesKept \in {0, 1}
    /\ retrySawChange \in {0, 1}
    /\ writeComplete \in {0, 1}

NoPhantomBomUserEdit == saved = 1 => (reported = 1 => bodyDiff = 1)

\* A completed write keeps the staged UTF-8 mark, or the write result reports the
\* miss. The claim reads the setting, never the gate, so a gate that never starts
\* the restore can not make it vacuous.
BomPersistedOnDisk ==
    writeComplete = 1 =>
        (stagedMark = 1 /\ EncodingOf(encodingSetting) = "utf8" =>
            diskMark = "utf8" \/ restoreReported = 1)

\* A UTF-16 or UTF-32 document never takes the UTF-8 mark.
NoUtf8MarkOnOtherEncoding == writeComplete = 1 => (EncodingOf(encodingSetting) /= "utf8" => diskMark /= "utf8")

\* A failed rename never damages the saved body.
NoLostBody == saved = 1 => bodyIntact = 1

\* A compare that saw a newer body stops the restore and keeps that body. A
\* write that lands before the compare, first attempt or retry delay, is kept.
ObservedChangeKept ==
    saved = 1 =>
        ((compare = "stale" => renameRan = 0 /\ newerBytesKept = 1)
         /\ (writeComplete = 1 /\ external \in {"early", "retry"} => newerBytesKept = 1)
         /\ (retrySawChange = 1 => renameRan = 0 /\ newerBytesKept = 1)
         /\ (attempt = 1 /\ external = "late" => renameRan = 0))
=============================================================================
