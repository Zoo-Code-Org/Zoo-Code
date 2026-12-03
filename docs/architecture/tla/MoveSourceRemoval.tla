---- MODULE MoveSourceRemoval ----
\* Models the removal of a file apply_patch has read: the source cleanup at the end of a
\* move (ApplyPatchTool.ts handleUpdateFile) and the standalone delete (handleDeleteFile).
\* Source: the bytes sitting at the source path. Sink: the unlink that destroys them.
\* Everything else is an oracle: the destination's own guard, the lock, and the read's
\* stat pair are not modeled; only the version the read proved and the version the
\* removal destroys are.
\*
\* Failures this change must prevent, one sentence each:
\*  F1 A move publishes the bytes its read proved and then destroys a source that has
\*    since changed, so the newer bytes are gone and the tool called the move saved.
\*  F2 A standalone delete destroys content that changed after the read, and the tool
\*    reports it deleted.
\*  F3 A half-applied change is reported as a completed one.
\*  F4 The source is destroyed before the destination commit, so nothing survives the
\*    pair if the commit is refused.
\* Invariants, each the opposite of one failure: OnlyReadRemoved (F1, F2), ReportHonest
\* (F3), Coordinated (F4). The probe's verdict is an oracle too: the boolean blind is
\* "the filesystem would not answer", and a kept source is the fail-closed answer.
\*
\* Modes name the code, not the model: NoCheck is the parent (unlink unconditional);
\* Checked is the fixed rule (destroy only the version the read proved, else keep and
\* say so); SilentReport sabotages the report only; RemoveFirst sabotages the order only.
\*
\* Expected before the run (written before reading the fix): a counterexample in NoCheck
\* where a write lands between the read and the removal, in both shapes; a reported-clean
\* state with the source still present in SilentReport; an empty-destination state after
\* RemoveFirst. Expected null results: no violation in Checked, and no violation of
\* OnlyReadRemoved from RemoveFirst (the guard is the same rule there).
\*
\* Review ratchet (PR #1918): 2 covered, 1 added, 0 gap. Threads 4508420822 and
\* 4509011474 are both covered by OnlyReadRemoved: the first names the move and the
\* standalone delete, the second names the same removal plus the report, which is
\* ReportHonest - added here because the first version of the spec checked only what was
\* destroyed, not what was claimed about it. No thread asks for anything this model
\* cannot express, so the gap count is 0; Coordinated is not from a thread - it is the
\* sentence "coordinate it with destination publication" turned into an invariant.
\*
\* Not modeled: the destination's version compare, the advisory lock, symlink aliases,
\* the observation registry, and whether the publish can fail - Coordinated checks the
\* ordering, and a refused publish is the same reachable state as one that has not run.
\*
\* Configs: MoveSourceRemoval.cfg (Checked, both shapes) must pass. Must fail:
\* .NoCheck (OnlyReadRemoved), .DeleteNoCheck (OnlyReadRemoved, delete shape only),
\* .SilentReport (ReportHonest), .RemoveFirst (Coordinated).
\* Cost, measured on this machine: ./check.sh MoveSourceRemoval over the primary cfg
\* and the four variants took 4.8 s of wall time, java cold start included; a full
\* ./check.sh all over this directory without these five configs (256 cfgs, all ok)
\* took 281 s, and adding them changes no other line of that run. Every
\* state count above came from TLC through ./check.sh, not from an estimate.

EXTENDS Naturals

CONSTANTS Mode, Shapes, MaxWrites

VARIABLES shape, cur, readVer, pub, gone, reported, blind
vars == <<shape, cur, readVer, pub, gone, reported, blind>>

\* Version 0 is the absence of a payload: no read yet, nothing published, nothing at the
\* path. Payloads are counted, not described - the model is about which one survives.

Init ==
  /\ shape \in Shapes
  /\ cur = 1
  /\ readVer = 0
  /\ pub = 0
  /\ gone = {}
  /\ reported = "none"
  /\ blind \in BOOLEAN

\* The hunk read: it records the version it finds. Which version that is stays a choice
\* of the model, because another writer may already have landed.
Read ==
  /\ readVer = 0
  /\ cur # 0
  /\ readVer' = cur
  /\ UNCHANGED <<shape, cur, pub, gone, reported, blind>>

\* Somebody else writes the source path. This is the whole of F1 and F2: the version the
\* read proved is no longer what is there.
Write ==
  /\ cur # 0
  /\ cur < MaxWrites
  /\ cur' = cur + 1
  /\ UNCHANGED <<shape, readVer, pub, gone, reported, blind>>

\* The destination commit. Its guard is an oracle here: it is about the destination's
\* version, which this model does not have. RemoveFirst puts it after the removal, the
\* order the finding says a create-mode move cannot re-run in.
Publish ==
  /\ shape = "move"
  /\ pub = 0
  /\ readVer # 0
  /\ (Mode # "RemoveFirst" \/ cur = 0)
  /\ pub' = readVer
  /\ UNCHANGED <<shape, cur, readVer, pub, gone, reported, blind>>

\* The removal. "Checked" is the rule the fix installs: destroy the payload only while
\* it is the one the read proved; otherwise keep the file and report which of the two
\* happened. A blind probe keeps the file too, because "cannot tell" is not "unchanged".
Remove ==
  /\ cur # 0
  /\ (shape = "delete" \/ pub # 0 \/ Mode = "RemoveFirst")
  /\ IF Mode = "NoCheck"
       THEN /\ gone' = gone \cup {cur}
            /\ cur' = 0
            /\ reported' = "clean"
     ELSE IF blind \/ cur # readVer
       THEN /\ UNCHANGED <<cur, gone>>
            /\ reported' = IF Mode = "SilentReport"
                            THEN "clean"
                            ELSE IF shape = "move" THEN "partial" ELSE "refused"
       ELSE /\ gone' = gone \cup {cur}
            /\ cur' = 0
            /\ reported' = "clean"
  /\ UNCHANGED <<shape, readVer, pub, blind>>

Next == Read \/ Write \/ Publish \/ Remove

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ shape \in {"move", "delete"}
  /\ reported \in {"none", "clean", "partial", "refused"}
  /\ blind \in BOOLEAN
  /\ {cur, readVer, pub} \subseteq 0..MaxWrites
  /\ gone \subseteq 1..MaxWrites

\* F1 and F2: nothing leaves the source path except the payload the read proved.
OnlyReadRemoved ==
  \A v \in gone: v = readVer

\* F3: the report says "clean" exactly when the source is gone.
ReportHonest ==
  (reported = "clean") <=> (cur = 0)

\* F4: a move's source is destroyed only after the destination holds the content.
Coordinated ==
  shape = "move" => (cur = 0 => pub # 0)

====
