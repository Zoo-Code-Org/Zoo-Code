---------------------------- MODULE FileWriteBom ----------------------------
(* Sources: the staged content a write tool hands DiffViewProvider. It is the
apply_diff constructNewFileContent output and the write_to_file model content,
stored as newContent in DiffViewProvider.update and DiffViewProvider.saveDirectly.
Sink: the user-edit report and the persisted file bytes in
DiffViewProvider.saveChanges. *)
(* Failure 1: a write whose staged content and editor content differ only by a
byte-order mark is reported to the model as a user edit of line 1. *)
(* Failure 2: a file written from staged content that begins with a
byte-order mark is persisted without it. *)
(* Invariant NoPhantomBomUserEdit: a user-edit report implies a real body
difference. Invariant BomPersistedOnDisk: a staged mark reaches the persisted
bytes. *)
(* Model: the editor document text never carries a mark, because update strips
all marks, so the editor mark input is fixed at 0 and the report reduces to
the staged mark and the body difference. A document save keeps a detected mark
on an existing file and writes none on a new file. The fixed save restores a
staged mark that the document save dropped. Both invariants are post-save
claims, so saved gates them; the pre-save state models the disk before the
write. *)
(* Oracles: VS Code save semantics, the strip helpers, and the patch formatter
are not copied. The model checks the report decision and the persisted mark.
The direct save path (write_to_file with preventFocusDisruption) writes the
string with fs.writeFile in utf-8, which keeps a leading mark; it is an oracle
here. *)
(* Simplify: saved gates the pre-save states because both invariants are
post-save claims. existed and preBom stay: a new file and an existing unmarked
file drop a staged mark for different reasons. No variable removed. *)
(* Sabotage NoBomNormalize replaces the report decision with the raw compare
that the unfixed code used. Sabotage NoBomRestore replaces the persisted mark
with the save-only value. Each must fail its named invariant only. *)
(* Cost: 3 configs, 7.6 s total on one agent. Findings: the first base run
failed BomPersistedOnDisk on a pre-save initial state (new file, staged mark);
the invariants are post-save claims, so saved gates them. Both sabotage runs
fail their named invariant only: NoBomNormalize the phantom report, NoBomRestore
the dropped mark. The counterexamples replay as the red unit and property
tests in DiffViewProvider.spec.ts, which failed on the unfixed code and pass
after the fix. *)
(* Results: FileWriteBom.cfg passes over 24 distinct states. Both sabotage
configs fail as required. Ratchet: 0 covered, 0 added, 0 gap (first version). *)
EXTENDS Naturals

CONSTANT CompareReports(_, _)   \* the save reports a user edit over (staged mark, body difference)
CONSTANT PersistBom(_, _, _)    \* the save persists a mark over (staged mark, file existed, pre mark)

VARIABLES stagedMark, existed, preBom, bodyDiff, diskBom, reported, saved
vars == <<stagedMark, existed, preBom, bodyDiff, diskBom, reported, saved>>

FixedCompare(marked, bodyDifference) == IF bodyDifference = 1 THEN 1 ELSE 0
FixedPersist(staged, existing, pre) ==
    IF staged = 1 THEN 1 ELSE IF existing = 1 THEN pre ELSE 0
RawCompare(marked, bodyDifference) == IF bodyDifference = 1 \/ marked = 1 THEN 1 ELSE 0
SaveOnlyPersist(staged, existing, pre) == IF existing = 1 THEN pre ELSE 0

Init ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ preBom = 1 => existed = 1    \* a new file carries no pre-existing mark
    /\ diskBom = preBom
    /\ reported = 0
    /\ saved = 0

SaveWrite ==
    /\ reported' = CompareReports(stagedMark, bodyDiff)
    /\ diskBom' = PersistBom(stagedMark, existed, preBom)
    /\ saved' = 1
    /\ UNCHANGED <<stagedMark, existed, preBom, bodyDiff>>

Spec == Init /\ [][SaveWrite]_vars

TypeOK ==
    /\ stagedMark \in {0, 1}
    /\ existed \in {0, 1}
    /\ preBom \in {0, 1}
    /\ bodyDiff \in {0, 1}
    /\ diskBom \in {0, 1}
    /\ reported \in {0, 1}
    /\ saved \in {0, 1}

NoPhantomBomUserEdit == saved = 1 => (reported = 1 => bodyDiff = 1)
BomPersistedOnDisk == saved = 1 => (stagedMark = 1 => diskBom = 1)
=============================================================================
