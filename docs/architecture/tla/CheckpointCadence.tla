---- MODULE CheckpointCadence ----
\* Purpose: checkpoint cadence: task-start baseline, per-write checkpoints, and the readers of the perWriteCheckpoints setting.
\* Source: initiateTaskLoop (Task.ts) and checkpointSave (src/core/checkpoints/index.ts) ON main; perWriteCheckpoints branch-only: feat/per-write-checkpoints-b1 @ 1090f52247.

\* Sink: the checkpoint store (one entry per successful write, the baseline entry) and the gated webview broadcast.

\* F1: the task-start baseline fires twice across start and resume, so a task gets two baseline restore points.
\* F2: a checkpoint records on a failed write or twice for one apply_patch, so the store holds an entry no successful write produced.

\* F3: a reader of perWriteCheckpoints skips checkpoints when the value is unset instead of applying the default-on; readers disagree.
\* F4 (#2399): the baseline broadcast reaches the webview as currentCheckpointUpdated, so every completed task offers See New Changes at a commit with no user change.

\* Invariants: BaselineFiresOncePerTask, OneCheckpointPerSuccessfulWrite, UnsetReadsAsDefaultOn, BaselineDoesNotBroadcast, UserCheckpointStillBroadcasts.

\* EXPECTED: base cfg passes clean; BaselineTwiceOnResume violates BaselineFiresOncePerTask; CheckpointOnFailure,
\*   PatchPerFileCheckpoints and ReaderTreatsUnsetAsOff violate OneCheckpointPerSuccessfulWrite.

\* EXPECTED: ReaderDefaultDrift violates UnsetReadsAsDefaultOn; BaselineBroadcasts violates BaselineDoesNotBroadcast;
\*   SkipSecondBroadcast violates UserCheckpointStillBroadcasts.

\* Configs: CheckpointCadence.cfg (Mode=Fixed, Setting=unset, must pass) plus .BaselineTwiceOnResume, .CheckpointOnFailure,
\*   .ReaderTreatsUnsetAsOff, .PatchPerFileCheckpoints, .BaselineBroadcasts, .ReaderDefaultDrift, .SkipSecondBroadcast; Setting stays unset in every cfg.

\* Ratchet: 0 covered, 1 added, 1 gap; PR 2965 review round. Added: broadcast counts with a skip variant (4904987887).

\* gap: 4905719256 (save without commit). Modeling the save outcome apart from file-write success interacts
\*   with OneCheckpointPerSuccessfulWrite; a checkpoint-recording redesign.

\* Adjacency: RunStateKernel.tla owns the task lifecycle and baseline vocabulary; CheckpointJournal.tla and CheckpointRestore.tla are the journal siblings.

\* Result: base cfg passed clean (432 states); every variant violated exactly its assigned invariant.
\* Cost: 8 TLC runs (1 base + 7 variants), each under a minute, one worker.

EXTENDS Integers, FiniteSets

CONSTANT Setting

Mode == "Fixed"

Readers == {"Hooks", "Provider", "Webview"}
MaxW == 2
MaxB == 3
MaxC == 8

VARIABLES baselineDone, baselines, okW, failW, patches, cps,
          baselineBroadcast, userRecords, userBroadcasts, readerSaw
vars == <<baselineDone, baselines, okW, failW, patches, cps,
         baselineBroadcast, userRecords, userBroadcasts, readerSaw>>

\* The default a reader applies when the setting is unset. Fixed is default-on everywhere; the two
\* reader sabotages make one reader (or the webview) treat unset as off.

ReaderDefault(r) ==
  IF Mode = "ReaderTreatsUnsetAsOff" THEN (IF r = "Hooks" THEN FALSE ELSE TRUE)
  ELSE IF Mode = "ReaderDefaultDrift" THEN (IF r = "Webview" THEN FALSE ELSE TRUE)
  ELSE TRUE

\* The value reader r resolves the setting to. Only an explicit false skips; unset is default-on.
readerValue(r) ==
  IF Setting = "unset" THEN ReaderDefault(r)
  ELSE IF Setting = "false" THEN FALSE ELSE TRUE

Init ==
  /\ baselineDone = FALSE /\ baselines = 0 /\ okW = 0 /\ failW = 0 /\ patches = 0 /\ cps = 0
  /\ baselineBroadcast = FALSE /\ userRecords = 0 /\ userBroadcasts = 0
  /\ readerSaw = [r \in Readers |-> "unread"]

\* initiateTaskLoop on task start: the one-time baseline, guarded by taskStartBaselineDone.
StartTask ==
  /\ baselines < MaxB /\ readerValue("Hooks") /\ ~baselineDone
  /\ baselineDone' = TRUE /\ baselines' = baselines + 1
  /\ baselineBroadcast' = IF Mode = "BaselineBroadcasts" THEN TRUE ELSE FALSE
  /\ UNCHANGED <<okW, failW, patches, cps, userRecords, userBroadcasts, readerSaw>>

\* initiateTaskLoop on resume: the fixed guard fires the baseline only when not done; the
\* BaselineTwiceOnResume reading drops the guard and fires it again.

ResumeTask ==
  /\ baselines < MaxB /\ readerValue("Hooks")
  /\ \/ (Mode # "BaselineTwiceOnResume" /\ ~baselineDone)
     \/ (Mode = "BaselineTwiceOnResume")
  /\ baselineDone' = TRUE /\ baselines' = baselines + 1
  /\ baselineBroadcast' = IF Mode = "BaselineBroadcasts" THEN TRUE ELSE FALSE
  /\ UNCHANGED <<okW, failW, patches, cps, userRecords, userBroadcasts, readerSaw>>

\* A successful write records one suppressed checkpoint; the user checkpoint still broadcasts.
WriteOk ==
  /\ okW < MaxW
  /\ okW' = okW + 1
  /\ cps' = cps + (IF readerValue("Hooks") THEN 1 ELSE 0)
  /\ userRecords' = userRecords + (IF readerValue("Hooks") THEN 1 ELSE 0)
  /\ userBroadcasts' = userBroadcasts + (IF readerValue("Hooks") /\ (Mode # "SkipSecondBroadcast" \/ userRecords = 0) THEN 1 ELSE 0)
  /\ UNCHANGED <<baselineDone, baselines, failW, patches, baselineBroadcast, readerSaw>>

\* A failed write records no checkpoint; CheckpointOnFailure records one anyway.
WriteFail ==
  /\ failW < MaxW
  /\ failW' = failW + 1
  /\ cps' = cps + (IF Mode = "CheckpointOnFailure" THEN 1 ELSE 0)
  /\ UNCHANGED <<baselineDone, baselines, okW, patches, userRecords, userBroadcasts,
                baselineBroadcast, readerSaw>>

\* apply_patch records exactly one checkpoint for the whole patch; PatchPerFileCheckpoints records
\* one per file instead.

Patch ==
  /\ patches < MaxW
  /\ patches' = patches + 1
  /\ cps' = cps + (IF readerValue("Hooks") THEN (IF Mode = "PatchPerFileCheckpoints" THEN 2 ELSE 1) ELSE 0)
  /\ userRecords' = userRecords + (IF readerValue("Hooks") THEN 1 ELSE 0)
  /\ userBroadcasts' = userBroadcasts + (IF readerValue("Hooks") /\ (Mode # "SkipSecondBroadcast" \/ userRecords = 0) THEN 1 ELSE 0)
  /\ UNCHANGED <<baselineDone, baselines, okW, failW, baselineBroadcast, readerSaw>>

\* A reader resolves the setting once and records what it saw.
Read(r) ==
  /\ readerSaw[r] = "unread"
  /\ readerSaw' = [readerSaw EXCEPT ![r] = IF readerValue(r) THEN "true" ELSE "false"]
  /\ UNCHANGED <<baselineDone, baselines, okW, failW, patches, cps,
                baselineBroadcast, userRecords, userBroadcasts>>

Next ==
  StartTask \/ ResumeTask \/ WriteOk \/ WriteFail \/ Patch \/ (\E r \in Readers : Read(r))

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ baselineDone \in BOOLEAN /\ baselines \in 0..MaxB
  /\ okW \in 0..MaxW /\ failW \in 0..MaxW /\ patches \in 0..MaxW /\ cps \in 0..MaxC
  /\ baselineBroadcast \in BOOLEAN /\ userRecords \in 0..4 /\ userBroadcasts \in 0..4
  /\ readerSaw \in [Readers -> {"unread", "true", "false"}]

\* F1: the baseline fires exactly once per task instance.
BaselineFiresOncePerTask == baselines <= 1

\* F2: one checkpoint per successful write and per patch (default-on).
OneCheckpointPerSuccessfulWrite == cps = okW + patches

\* F3: every reader treats unset as the shared default-on (no reader resolves unset as false).
UnsetReadsAsDefaultOn == \A r \in Readers : readerSaw[r] # "false"

\* F4: the task-start baseline does not broadcast; user checkpoints still do.
BaselineDoesNotBroadcast == ~baselineBroadcast
UserCheckpointStillBroadcasts == userBroadcasts >= userRecords

====
