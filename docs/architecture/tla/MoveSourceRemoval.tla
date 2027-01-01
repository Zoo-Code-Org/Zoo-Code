---- MODULE MoveSourceRemoval ----
\* Functions: the removal of a file apply_patch has read - the source cleanup at the end of a move
\* (ApplyPatchTool.ts handleUpdateFile) and the standalone delete (handleDeleteFile). Proposed design,
\* not on main: PR #1915 updates ApplyPatchTool.ts; guardedWrite.ts is added by PR #1917 and PR #1405.

\* Source: the bytes sitting at the source path. Sink: the unlink that destroys them.

\* Everything else is an oracle: the destination's own guard, the lock and the read's stat pair are
\* not modeled; only the version a read proved, a probe saw and the removal destroys.

\* Failures this change must prevent, one sentence each:

\* F1 A move publishes the bytes its read proved and then destroys a source that has since
\* changed, so the newer bytes are gone and the tool called the move saved.

\* F2 A standalone delete destroys content that changed after the read, and the tool reports it
\* deleted.

\* F3 A half-applied change is reported as a completed one.

\* F4 The source is destroyed before the destination commit, so nothing survives the pair if the
\* commit is refused.

\* F5 The probe that authorizes the removal and the unlink that performs it are two steps with
\* nothing between them, so a write can land after the probe accepted a version.

\* F6 A path no read ever verified a version is unlinked anyway, so bytes no reading named leave
\* the source with nothing authorizing them.

\* Invariants, each the opposite of one failure: OnlyReadRemoved (F1, F2, F5, F6), ReportHonest
\* (F3), Coordinated (F4).

\* The probe's verdict is an oracle too: the verdict "the filesystem would not answer" keeps the
\* source, because a kept source is the fail-closed answer.

\* Modes name the code, not the model: NoCheck is the parent (unlink unconditional). Checked is
\* the fixed rule - destroy only the version the probe still finds to be the one the read proved.

\* SilentReport sabotages the report only; RemoveFirst sabotages the order only. Interloper is the
\* fixed rule with the code's real spacing, so a write may land between the probe and the unlink;

\* Tokenless is the fixed rule read the way handleDeleteFile reads it, where a path with no
\* verified version gets no probe and is unlinked anyway.

\* Configs: MoveSourceRemoval.cfg (Checked, both shapes) must pass. Must fail: .NoCheck and
\* .DeleteNoCheck (OnlyReadRemoved), .SilentReport (ReportHonest), .RemoveFirst (Coordinated).

\* .Interloper (OnlyReadRemoved, F5), .Tokenless (OnlyReadRemoved, F6),
\* .BadProbe (ProbeAnswerSound), .BlindAsSame (NoBlindUnlink).

\* Result: primary clean at 59 distinct (87 generated, depth 6); every variant violated exactly
\* the invariant its config assigns. .NoCheck 10 (11, 5, F1), .DeleteNoCheck 7 (7, 4, F2),
\* .SilentReport 19 (20, 3), .RemoveFirst 16 (17, 4), .Interloper 51 (66, 5), .Tokenless 19 (20, 3),
\* .BadProbe 13 (13, 3, ProbeAnswerSound), .BlindAsSame 34 (39, 4, NoBlindUnlink).

\* .Interloper: read proves version 1, probe answers same, a write lands (the path now holds 2),
\* unlink - gone = {2} while readVer = 1.

\* .Tokenless: a read completes and verifies nothing, then unlink - gone = {1} while readVer = 0,
\* and the tool called it deleted.

\* The null results held: the primary is clean, and no variant went quiet. With the tokenless read
\* switched off .Tokenless is clean (46 distinct): its violation is F6, not .NoCheck restated.

\* The destroy-after-a-write reading is reachable on top of the tokenless one, and both are
\* reported.

\* A clean primary run is not evidence about F5: in Checked the unlink still requires the proved
\* version, so an interloper is caught rather than excluded; only .Interloper shows the interval.

\* Findings, review ratchet (PR #1918): 4 covered, 1 added invariant, 2 gaps. Threads 4508420822
\* and 4509011474 were covered by OnlyReadRemoved before this extension.

\* Threads 4789495518 and 4789495529 are covered by this extension: read completion is a state of
\* its own (readState), and the probe is its own action storing its own answer (probe).

\* ReportHonest is the added invariant, for the report half of the findings; not from a thread
\* either. Coordinated is not from a thread: "coordinate it with destination publication" as an invariant.

\* Ratchet (PR #2958 thread 4904337100): 1 added - Unlink reports retention when the source changes
\* after the probe answered same, so the mismatch is no longer a silent dead end.

\* Gap 1 (thread 4789495509): a completed read that verified no version is kept by Checked while
\* the shipped delete unlinks it; the spec can show the two readings only in two configs.

\* Gap 2: a failed unlink after the destination committed, which the tool reports as saved, has
\* no state in this model at all.

\* Not modeled: the interval between the probe and the unlink is serialized in Checked but is a
\* bare fs.unlink outside the lock in the code, so F5 is named, not closed.

\* A tokenless path keeps in Checked and is unlinked in the code - Tokenless is that reading, so F6 is
\* named, not closed. A failed unlink after the commit leaves the move reported as saved with the source on disk.

\* Also not modeled: the destination's version compare, the advisory lock, symlink aliases, the
\* observation registry, a source that vanished before the probe, and a refused publish.

\* Cost: seven configs ran end to end through ./check.sh to exit 0 three times, in 5 s, 7 s and
\* 8 s of wall time, java cold start included; the spread is process start-up and machine load.

EXTENDS Naturals

Mode == "Checked"

CONSTANTS Shapes, MaxWrites, AllowReadNoToken

VARIABLES shape, cur, readVer, pub, gone, reported, readState, probe, probeCur
vars == <<shape, cur, readVer, pub, gone, reported, readState, probe, probeCur>>

\* Version 0 is the absence of a payload: no read yet, nothing published, nothing at the path.
\* Payloads are counted, not described - the model is about which one survives.

\* readState separates a read that proved a version from one that proved nothing, because
\* readVer = 0 alone cannot tell them apart.

\* probe is what the version probe answered, kept separate from readVer so that a write
\* between the probe and the unlink is visible. probeCur records cur when Probe ran.

Init ==
  /\ shape \in Shapes
  /\ cur = 1
  /\ readVer = 0
  /\ pub = 0
  /\ gone = {}
  /\ reported = "none"
  /\ readState = "none"
  /\ probe = "none"
  /\ probeCur = 0

\* The hunk read: it records the version it finds. Which version that is stays a choice
\* of the model, because another writer may already have landed.
Read ==
  /\ readState = "none"
  /\ cur # 0
  /\ readState' = "proved"
  /\ readVer' = cur
  /\ UNCHANGED <<shape, cur, pub, gone, reported, probe, probeCur>>

\* A read that completes and verifies nothing: the tool has no version to compare against
\* for this path afterwards, which is the state the review asks to keep distinct.
ReadNoToken ==
  /\ AllowReadNoToken
  /\ readState = "none"
  /\ readState' = "blind"
  /\ UNCHANGED <<shape, cur, readVer, pub, gone, reported, probe, probeCur>>

\* Somebody else writes the source path. This is the whole of F1 and F2, and the interloper of
\* F5: the version the read proved, or the probe accepted, is no longer what is there.
Write ==
  /\ cur # 0
  /\ cur < MaxWrites
  /\ cur' = cur + 1
  /\ UNCHANGED <<shape, readVer, pub, gone, reported, readState, probe, probeCur>>

\* The destination commit. Its guard is an oracle here: it is about the destination's version,
\* which this model does not have.

\* RemoveFirst puts it after the removal, the order a create-mode move cannot re-run in.
Publish ==
  /\ shape = "move"
  /\ pub = 0
  /\ readVer # 0
  /\ (Mode # "RemoveFirst" \/ cur = 0)
  /\ pub' = readVer
  /\ UNCHANGED <<shape, cur, readVer, gone, reported, readState, probe, probeCur>>

\* The version probe, as one action. It answers with the version at the source path now, or
\* refuses. BadProbe lets the probe answer "same" even when cur # readVer.
Probe ==
  /\ probe = "none"
  /\ readState = "proved"
  /\ cur # 0
  /\ Mode # "NoCheck"
  /\ probeCur' = cur
  /\ IF Mode = "BadProbe"
       THEN probe' \in {"same", "other", "blind"}
       ELSE IF cur = readVer
         THEN probe' \in {"same", "blind"}
         ELSE probe' \in {"other", "blind"}
  /\ UNCHANGED <<shape, cur, readVer, pub, gone, reported, readState>>

\* The report a kept source earns: SilentReport claims the delete or move finished though
\* nothing was destroyed; the honest report names which of the two shapes is only partly done.
KeptReport ==
  IF Mode = "SilentReport" THEN "clean"
  ELSE IF shape = "move" THEN "partial"
  ELSE "refused"

\* The sink. Checked is the rule the fix installs: destroy only while the path still holds the
\* version the read proved; a refused or different answer keeps the file.

\* "Cannot tell" is not "unchanged". Interloper destroys whatever the probe accepted even when a
\* write landed after it, the code's spacing; Tokenless destroys a path whose read proved nothing.
Unlink ==
  /\ cur # 0
  /\ readState # "none"
  /\ (shape = "delete" \/ pub # 0 \/ Mode = "RemoveFirst")
  /\ (Mode = "NoCheck" \/ probe # "none" \/ readState # "proved")
  /\ IF Mode = "NoCheck"
       THEN /\ gone' = gone \cup {cur}
            /\ cur' = 0
            /\ reported' = "clean"
     ELSE IF probe = "other" \/ (probe = "blind" /\ Mode # "BlindAsSame")
       THEN /\ UNCHANGED <<cur, gone>>
            /\ reported' = KeptReport
     ELSE IF probe = "same" \/ (probe = "blind" /\ Mode = "BlindAsSame")
       THEN IF Mode = "Interloper" \/ cur = readVer
            THEN /\ gone' = gone \cup {cur}
                 /\ cur' = 0
                 /\ reported' = "clean"
            ELSE /\ UNCHANGED <<cur, gone>>
                 /\ reported' = KeptReport
     ELSE IF probe = "none"
       THEN /\ gone' = IF Mode = "Tokenless" THEN gone \cup {cur} ELSE gone
            /\ cur' = IF Mode = "Tokenless" THEN 0 ELSE cur
            /\ reported' = IF Mode = "Tokenless" THEN "clean" ELSE KeptReport
     ELSE FALSE \* probe has only the four answers above, so no fifth branch exists
  /\ UNCHANGED <<shape, readVer, pub, readState, probe, probeCur>>

Next == Read \/ ReadNoToken \/ Write \/ Publish \/ Probe \/ Unlink

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ shape \in {"move", "delete"}
  /\ reported \in {"none", "clean", "partial", "refused"}
  /\ readState \in {"none", "blind", "proved"}
  /\ probe \in {"none", "blind", "same", "other"}
  /\ {cur, readVer, pub, probeCur} \subseteq 0..MaxWrites
  /\ gone \subseteq 1..MaxWrites

\* F1, F2, F5 and F6: nothing leaves the source path except the payload the read proved. An interloper's
\* payload and a tokenless path's payload are both violations, so both are configs of this invariant.
OnlyReadRemoved ==
  \A v \in gone: v = readVer

\* F3: the report says "clean" exactly when the source is gone.
ReportHonest ==
  (reported = "clean") <=> (cur = 0)

\* F4: a move's source is destroyed only after the destination holds the content.
Coordinated ==
  shape = "move" => (cur = 0 => pub # 0)

\* The stored probe verdict matches what the source held at probe time.
ProbeAnswerSound ==
  /\ (probe = "same" => probeCur = readVer)
  /\ (probe = "other" => probeCur # readVer)

\* Unlink never removes a file after a blind probe verdict.
NoBlindUnlink ==
  (probe = "blind") => (gone = {})

====

