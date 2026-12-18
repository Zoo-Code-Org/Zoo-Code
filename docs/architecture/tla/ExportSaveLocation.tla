---- MODULE ExportSaveLocation ----
\* Purpose: the remembered lastSettingsExportPath and its two dialog readers.
\* Source: isUsableSaveDirectory in src/utils/export.ts is branch-only

\*   (fix/export-save-location-stale-path @ 58790f62d7, PR #2311); main has no validation.
\* Sink: showSaveDialog (W_OK, exportSettings) and showOpenDialog (R_OK, importSettings)

\*   default URI in src/core/config/importExport.ts, plus saveLastExportPath after a write.
\*  F1 A stale remembered directory becomes the dialog default and a silent substitution is unreported.

\*  F2 The remember runs before the write, so a failed write steers the next dialog.
\*  F3 An export outcome is not reported, so a silent fallback looks like success.

\* Invariants: DialogDefaultValid (F1), RememberAfterSuccess (F2), UserVisibleReport (F3).
\* EXPECTED: base cfg passes; StaleDefault and OneReaderValidated violate

\*   DialogDefaultValid. Null result: no failure beyond F1-F3.
\* Configs: ExportSaveLocation.cfg (Mode=Fixed) must pass; .StaleDefault and .OneReaderValidated

\*   each fail exactly their assigned invariant; the F2/F3 invariants hold structurally.
\* Ratchet: 0 covered, 0 added, 0 gap; no review round on these spec files; PR 0 threads.

\* Result: base PASS (4545 states, 568 distinct); StaleDefault FAIL (50/34); OneReaderValidated
\*   FAIL (51/35). Cost: 3 runs, each under 2 seconds on TLC 2.19, 1 worker.

\* Adjacency: ChatDiffDefault.tla (PR 2969) is the setting-value reader sibling;
\*   CheckpointCadence.tla (PR 2965) and ChangeCardDetail.tla (PR 2966) are reader siblings.


EXTENDS Integers

Mode == "Fixed"

Readers == {"SaveDialog", "OpenDialog"}
RememberedStates == {"absent", "valid", "missing", "notDirectory", "unwritable"}
Handed == {"unread", "none", "remembered"}

VARIABLES remembered, why, handed, atOpen, lastOutcome, reported, rememberOutcome
vars == <<remembered, why, handed, atOpen, lastOutcome, reported, rememberOutcome>>

\* Usable for reader r: the directory exists, is a directory, and carries the access the
\* reader needs (W_OK for save, R_OK for open; the code ORs X_OK in).

Usable(s, r) ==
  CASE s = "valid" -> TRUE
  [] s = "unwritable" -> r = "OpenDialog"
  [] s = "absent" -> FALSE
  [] s = "missing" -> FALSE
  [] s = "notDirectory" -> FALSE

\* Does reader r validate the remembered path before handing it to the dialog? The
\* absent case hands no default in every mode; main skips an undefined remembered path.

Validates(r) == Mode = "Fixed" \/ (Mode = "OneReaderValidated" /\ r = "SaveDialog")

Hand(r) ==
  IF remembered = "absent" THEN "none"
  ELSE IF Validates(r) THEN (IF Usable(remembered, r) THEN "remembered" ELSE "none")
  ELSE "remembered"

Init ==
  /\ remembered = "absent"
  /\ why = "none"
  /\ handed = [r \in Readers |-> "unread"]
  /\ atOpen = [r \in Readers |-> "never"]
  /\ lastOutcome = "none"
  /\ reported = "none"
  /\ rememberOutcome = "none"

\* A reader opens its dialog and reads the remembered path.
Open(r) ==
  /\ atOpen' = [atOpen EXCEPT ![r] = remembered]
  /\ handed' = [handed EXCEPT ![r] = Hand(r)]
  /\ UNCHANGED <<remembered, why, lastOutcome, reported, rememberOutcome>>

\* The export writes: the outcome decides the remember and every outcome reaches the user;
\* the remember-failure warning path (branch) is not modeled and cannot change the path.

Write(o) ==
  /\ o \in {"ok", "fail"}
  /\ (o = "ok" =>
      /\ remembered' = "valid"
      /\ why' = "confirmed"
      /\ rememberOutcome' = "ok"
      /\ reported' = "info")
  /\ (o = "fail" =>
      /\ UNCHANGED <<remembered, why, rememberOutcome>>
      /\ reported' = "error")
  /\ lastOutcome' = o
  /\ UNCHANGED <<handed, atOpen>>

\* The environment shifts the remembered path: drive unmounted, remounted under another
\*   letter, read-only. The environment never makes the path valid; only a successful write does.

Shift ==
  /\ remembered' \in RememberedStates \ {"valid"}
  /\ why' = "environment"
  /\ UNCHANGED <<handed, atOpen, lastOutcome, reported, rememberOutcome>>

Next == (\E r \in Readers : Open(r)) \/ (\E o \in {"ok", "fail"} : Write(o)) \/ Shift

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ remembered \in RememberedStates
  /\ why \in {"none", "confirmed", "environment"}
  /\ handed \in [Readers -> Handed]
  /\ atOpen \in [Readers -> (RememberedStates \union {"never"})]
  /\ lastOutcome \in {"none", "ok", "fail"}
  /\ reported \in {"none", "error", "info"}
  /\ rememberOutcome \in {"none", "ok"}

\* F1: a dialog aimed at the remembered directory got a directory usable for that
\* reader; otherwise no remembered default is handed.

DialogDefaultValid ==
  \A r \in Readers :
    atOpen[r] = "never" \/ handed[r] = "none" \/ Usable(atOpen[r], r)

\* F2: the remembered path is valid only because a successful write put it there.
RememberAfterSuccess == remembered = "valid" => rememberOutcome = "ok"

\* F3: every write outcome reaches the user.
UserVisibleReport == lastOutcome = "none" \/ reported # "none"
====
