---- MODULE MoveSourceRemoval ----
\* Models the removal of a file apply_patch has read: the source cleanup at the end of a
\* move (ApplyPatchTool.ts handleUpdateFile) and the standalone delete (handleDeleteFile).
\* Source: the bytes sitting at the source path. Sink: the unlink that destroys them.
\* Everything else is an oracle: the destination's own guard, the lock, and the read's
\* stat pair are not modeled; only the version a read proved, the version a probe saw, and
\* the version the removal destroys are.

\* Failures this change must prevent, one sentence each:
\*   F1 A move publishes the bytes its read proved and then destroys a source that has
\*      since changed, so the newer bytes are gone and the tool called the move saved.
\*   F2 A standalone delete destroys content that changed after the read, and the tool
\*      reports it deleted.
\*   F3 A half-applied change is reported as a completed one.
\*   F4 The source is destroyed before the destination commit, so nothing survives the
\*      pair if the commit is refused.
\*   F5 The probe that authorizes the removal and the unlink that performs it are two
\*      steps with nothing between them, so a write can land after the probe accepted a
\*      version and the unlink destroys the version nobody proved.
\*   F6 A path no read ever verified a version is unlinked anyway, so bytes no reading
\*      named leave the source with nothing authorizing them.

\* Invariants, each the opposite of one failure: OnlyReadRemoved (F1, F2, F5, F6),
\* ReportHonest (F3), Coordinated (F4). The probe's verdict is an oracle too: the verdict
\* "the filesystem would not answer" keeps the source, because a kept source is the
\* fail-closed answer.

\* Modes name the code, not the model: NoCheck is the parent (unlink unconditional);
\* Checked is the fixed rule (destroy only the version the probe still finds to be the one
\* the read proved, else keep and say so); SilentReport sabotages the report only;
\* RemoveFirst sabotages the order only; Interloper is the fixed rule with the code's real
\* spacing, so a write may land between the probe and the unlink; Tokenless is the fixed
\* rule read the way handleDeleteFile reads it, where a path with no verified version gets
\* no probe and is unlinked anyway.

\* Expected before the run for this extension (written before running it, and before the
\* review comments for this file were read): removing the vacuous removal is the point of
\* tracking read completion, so NoCheck and DeleteNoCheck must reach their violation
\* through a read that completed - if a removal straight out of Init still violated
\* OnlyReadRemoved, the new variable had changed nothing. Expected in addition: the primary
\* config stays clean, which now asserts that no interloper removed anything, so a clean
\* primary run is not evidence about F5; Interloper violates OnlyReadRemoved and nothing
\* else, with the counterexample issue, probe, write, unlink in that order, which is the
\* order the model could not name before; Tokenless violates OnlyReadRemoved and nothing
\* else, on a completed read that verified no version; SilentReport, RemoveFirst, NoCheck
\* and DeleteNoCheck keep violating the invariant each was assigned. Expected null result:
\* no violation of Coordinated or ReportHonest introduced by the new actions, and no
\* counterexample in which a removal runs with no read attempt at all.
\*
\* Actual after the run for this extension (./check.sh MoveSourceRemoval over the primary
\* config and the six variants: exit 0, between 5 s and 8 s of wall time end to end on the
\* three times it was timed here). The seven per-config runs, java cold start each time, took
\* 7 s as one batch and 11 s as another. MoveSourceRemoval.cfg is clean at 52 distinct states
\* (78 states generated, search depth 6), against 32 for the version this extension replaced.
\* Every variant violated exactly the invariant the Configs paragraph assigns it, and no
\* other: .NoCheck - OnlyReadRemoved - 16 distinct (17 generated, depth 3); .DeleteNoCheck -
\* OnlyReadRemoved - 8 (8, depth 3); .SilentReport - ReportHonest - 19 (20, depth 3);
\* .RemoveFirst - Coordinated - 15 (17, depth 4); .Interloper - OnlyReadRemoved - 47 (66,
\* depth 5); .Tokenless - OnlyReadRemoved - 19 (20, depth 3). The two new counterexamples, as
\* TLC returns them: .Interloper is read (proves version 1), probe answers same, a write
\* lands (the path now holds 2), unlink - gone = {2} while readVer = 1, which is the order
\* the model could not name before this extension; .Tokenless is a read that completes and
\* verifies nothing, then unlink - gone = {1} while readVer = 0, and the tool called it
\* deleted - the Expected paragraph called that first step "issue", borrowing the word from
\* the sibling spec, and the action that runs first is the read. The expected verdicts all
\* held, and the two null results held: the primary is clean, and no variant went quiet.
\*  A1  The prediction that NoCheck and DeleteNoCheck must reach their violation through a
\*     read that completed held, but the shortest trace TLC returns for both now runs through
\*     the tokenless reading: read completes, verifies nothing, unlink destroys version 1
\*     while readVer is 0. A removal straight out of Init is gone - Unlink requires
\*     readState # "none" - but the counterexample is still not the interloper shape. It was
\*     re-run with the tokenless reading switched off (ReadNoToken == FALSE in a copy outside
\*     the repository, so nothing here depends on an uncommitted file): .NoCheck then violates
\*     OnlyReadRemoved at 16 distinct states (17, depth 4) as read, write, unlink with
\*     gone = {2} against readVer = 1, and .DeleteNoCheck the same at 7 (7, depth 4). So the
\*     destroy-after-a-write reading is reachable for a read that proved a version, and the
\*     tokenless reading is reachable on top of it; both are reported rather than one.
\*  A2  The same copy, unchanged otherwise, makes .Tokenless clean at 46 distinct states
\*     (67, depth 6): with no tokenless read there is nothing for that config to show, which
\*     is the negative control that says its violation is F6 and not a restatement of .NoCheck.
\*  A3  As predicted, a clean primary run is not evidence about F5: in Checked the unlink
\*     still requires the path to hold the proved version, so an interloper is caught rather
\*     than excluded, and only .Interloper shows the interval.

\* Review ratchet (PR #1918): 4 covered, 1 added invariant, 2 gaps. Threads 4508420822 and
\* 4509011474 were covered by OnlyReadRemoved before this extension: the first names the move
\* and the standalone delete, the second names the same removal plus the report, which is
\* ReportHonest - added because the first version of the spec checked only what was
\* destroyed, not what was claimed about it; that one is not from a thread either. Threads
\* 4789495518 and 4789495529 are covered by this extension: read completion is a state of its
\* own now (readState), so no removal runs before the read has completed; the probe is its
\* own action storing its own answer (probe), so the interval between it and the unlink is
\* expressible, and .Interloper and .Tokenless are configs that break OnlyReadRemoved in
\* exactly those two shapes. Thread 4789495509 asked what the checked model does not cover
\* and asked for those limits to be named in the header: they are named below, and both stay
\* gaps rather than claims of coverage - a completed read that verified no version is kept by
\* the rule this spec calls Checked while the shipped delete unlinks it, and the spec can
\* show the two readings only in two configs, never as one shipped rule; and a failed unlink
\* after the destination committed, which the tool reports as saved, has no state in this
\* model at all. Coordinated is not from a thread: it is the sentence "coordinate it with
\* destination publication" turned into an invariant.

\* Not modeled, and what each one costs the reading above: the interval between the probe
\* and the unlink is serialized in Checked and is not serialized in the code, where the
\* unlink after an accepted probe is a bare fs.unlink outside the lock the guard uses -
\* Interloper is that reading, so F5 is named, not closed; a path with no verified version
\* keeps in Checked and is unlinked in the code - Tokenless is that reading, so F6 is
\* named, not closed; a failed unlink after the destination committed leaves the move
\* reported as saved with the source still on disk, and this model has no unlink failure
\* at all, so that report is not modeled even though ReportHonest is the invariant the
\* same observable would break; also unmodeled: the destination's version compare, the
\* advisory lock, symlink aliases, the observation registry, a source that vanished before
\* the probe, and whether the publish can fail - Coordinated checks the ordering, and a
\* refused publish is the same reachable state as one that has not run.

\* Configs: MoveSourceRemoval.cfg (Checked, both shapes) must pass. Must fail:
\* .NoCheck (OnlyReadRemoved), .DeleteNoCheck (OnlyReadRemoved, delete shape only),
\* .SilentReport (ReportHonest), .RemoveFirst (Coordinated), .Interloper (OnlyReadRemoved,
\* F5), .Tokenless (OnlyReadRemoved, F6).

\* Cost, measured on this machine: this extension's seven configs (the primary plus six
\* variants) ran end to end through ./check.sh to exit 0 three times, in 5 s, 7 s and 8 s of
\* wall time, java cold start included; the spread is process start-up and machine load, not
\* the search. The seven per-config runs took 7 s as one batch and 11 s as another. The
\* version this extension replaced ran its primary and its four variants in 4.8 s, with 32
\* distinct states in the primary and 5, 11, 11 and 10 in the variants; the count above for
\* this run is 52 in the primary and 16, 8, 19, 15, 47 and 19 in the variants, and the
\* directory sweep was not re-run in this cell. TLC stamps some per-config logs with a finish
\* time that does not match the outer measurement, which is JVM and WSL clock skew; the outer
\* measurement is what is reported here.

EXTENDS Naturals

CONSTANTS Mode, Shapes, MaxWrites

VARIABLES shape, cur, readVer, pub, gone, reported, readState, probe
vars == <<shape, cur, readVer, pub, gone, reported, readState, probe>>

\* Version 0 is the absence of a payload: no read yet, nothing published, nothing at the
\* path. Payloads are counted, not described - the model is about which one survives.
\* readState separates a read that has not happened from one that completed and proved a
\* version from one that completed and proved nothing, because readVer = 0 alone cannot
\* tell those last two apart. probe is what the version probe answered, and it is kept
\* separate from readVer so that a write between the probe and the unlink is visible.

Init ==
  /\ shape \in Shapes
  /\ cur = 1
  /\ readVer = 0
  /\ pub = 0
  /\ gone = {}
  /\ reported = "none"
  /\ readState = "none"
  /\ probe = "none"

\* The hunk read: it records the version it finds. Which version that is stays a choice
\* of the model, because another writer may already have landed.
Read ==
  /\ readState = "none"
  /\ cur # 0
  /\ readState' = "proved"
  /\ readVer' = cur
  /\ UNCHANGED <<shape, cur, pub, gone, reported, probe>>

\* A read that completes and verifies nothing: the tool has no version to compare against
\* for this path afterwards, which is the state the review asks to keep distinct.
ReadNoToken ==
  /\ readState = "none"
  /\ readState' = "blind"
  /\ UNCHANGED <<shape, cur, readVer, pub, gone, reported, probe>>

\* Somebody else writes the source path. This is the whole of F1 and F2, and the interloper
\* of F5: the version the read proved, or the version the probe accepted, is no longer what
\* is there.
Write ==
  /\ cur # 0
  /\ cur < MaxWrites
  /\ cur' = cur + 1
  /\ UNCHANGED <<shape, readVer, pub, gone, reported, readState, probe>>

\* The destination commit. Its guard is an oracle here: it is about the destination's
\* version, which this model does not have. RemoveFirst puts it after the removal, the
\* order the finding says a create-mode move cannot re-run in.
Publish ==
  /\ shape = "move"
  /\ pub = 0
  /\ readVer # 0
  /\ (Mode # "RemoveFirst" \/ cur = 0)
  /\ pub' = readVer
  /\ UNCHANGED <<shape, cur, readVer, gone, reported, readState, probe>>

\* The version probe, as one action. It answers with the version at the source path now,
\* or refuses. It never clears anything: the answer is stored so that the unlink can be
\* compared against it, which is what makes the order between the two expressible.
Probe ==
  /\ probe = "none"
  /\ readState = "proved"
  /\ cur # 0
  /\ Mode # "NoCheck"
  /\ IF cur = readVer
       THEN probe' \in {"same", "blind"}
       ELSE probe' \in {"other", "blind"}
  /\ UNCHANGED <<shape, cur, readVer, pub, gone, reported, readState>>

\* The report a kept source earns: SilentReport claims the delete or move finished even
\* though nothing was destroyed, and the honest report names which of the two shapes is
\* only partly done.
KeptReport ==
  IF Mode = "SilentReport" THEN "clean"
  ELSE IF shape = "move" THEN "partial"
  ELSE "refused"

\* The sink. Checked is the rule the fix installs: destroy only while the path still holds
\* the version the read proved; a refused or different answer keeps the file, because
\* "cannot tell" is not "unchanged". Interloper destroys whatever the probe accepted even
\* when a write landed after it, which is the code's spacing; Tokenless destroys a path
\* whose read proved nothing, which is how handleDeleteFile reads that case.
Unlink ==
  /\ cur # 0
  /\ readState # "none"
  /\ (shape = "delete" \/ pub # 0 \/ Mode = "RemoveFirst")
  /\ (Mode = "NoCheck" \/ probe # "none" \/ readState # "proved")
  /\ IF Mode = "NoCheck"
       THEN /\ gone' = gone \cup {cur}
            /\ cur' = 0
            /\ reported' = "clean"
     ELSE IF probe = "blind" \/ probe = "other"
       THEN /\ UNCHANGED <<cur, gone>>
            /\ reported' = KeptReport
     ELSE IF probe = "same"
       THEN /\ (Mode = "Interloper" \/ cur = readVer)
            /\ gone' = gone \cup {cur}
            /\ cur' = 0
            /\ reported' = "clean"
     ELSE IF probe = "none"
       THEN /\ gone' = IF Mode = "Tokenless" THEN gone \cup {cur} ELSE gone
            /\ cur' = IF Mode = "Tokenless" THEN 0 ELSE cur
            /\ reported' = IF Mode = "Tokenless" THEN "clean" ELSE KeptReport
     ELSE FALSE \* probe has only the four answers above, so no fifth branch exists
  /\ UNCHANGED <<shape, readVer, pub, readState, probe>>

Next == Read \/ ReadNoToken \/ Write \/ Publish \/ Probe \/ Unlink

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ shape \in {"move", "delete"}
  /\ reported \in {"none", "clean", "partial", "refused"}
  /\ readState \in {"none", "blind", "proved"}
  /\ probe \in {"none", "blind", "same", "other"}
  /\ {cur, readVer, pub} \subseteq 0..MaxWrites
  /\ gone \subseteq 1..MaxWrites

\* F1, F2, F5 and F6: nothing leaves the source path except the payload the read proved.
\* An interloper's payload and a tokenless path's payload are both violations, which is why
\* Interloper and Tokenless are configs of this invariant rather than prose about it.
OnlyReadRemoved ==
  \A v \in gone: v = readVer

\* F3: the report says "clean" exactly when the source is gone.
ReportHonest ==
  (reported = "clean") <=> (cur = 0)

\* F4: a move's source is destroyed only after the destination holds the content.
Coordinated ==
  shape = "move" => (cur = 0 => pub # 0)

====

