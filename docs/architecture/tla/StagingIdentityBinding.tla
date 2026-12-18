---- MODULE StagingIdentityBinding ----
\* Functions: the two names an approved write publishes through - the private staging directory it
\* takes inside the target's parent, and the staged file inside that directory.

\* Source: the creation the writer performs (safeWriteText's _stagingDir), the descriptor it opens the
\* staged file through, the identity it records for that name, and the commit rename that publishes.

\* Sink: the file the target names after the commit. An actor who can rename entries in the target's
\* parent, and who the rights question leaves a way in beside the staged file, is the whole hazard.

\* So squat, create, narrow, stage, swap, handle lookup, path lookup, refuse, record and commit are
\* twelve actions with room between them, the commit carrying the re-check because gate and rename are one block.

\* A generation changes only when the actor swaps, so an identity that moves is the actor's move rather
\* than an unexplained bump of the writer's own file.

\* Everything else is an oracle: the mode bits, the umask, the Windows DACL narrowing, the advisory lock,
\* the caller-supplied staging path, and the backup and restore steps.

\* Failures this change must prevent, one sentence each:

\* F1 An actor takes the staging name before the writer does, and the writer stages into a directory it
\* did not create, so what it publishes is whatever that actor leaves at the staged name.

\* F2 The identity recorded for the staged name is taken from a lookup of the path after the write, so a
\* file the actor put at that name before the lookup is recorded as the writer's own and the commit publishes it.

\* F3 The writer narrows the rights of a directory it did not create, because chmodSync follows
\* whatever the adopted name answers.

\* F4 A taken staging name ends the write instead of being replaced by a fresh name, so an actor who can
\* squat names stops every write into the target's directory.

\* Invariants, each the opposite of one failure: PublishesWhatItStaged (F1, F2), RecordIsHandleIdentity
\* (F2), StagesInOwnDirectory (F1), NarrowsOnlyOwnDirectory (F3), FreshNameOnTakenName (F4).

\* Modes name the code, not the model. Taken is the shipped rule: creation is exclusive, a taken name is
\* retried under a fresh one, the record is made only when the descriptor's identity and a lookup's agree.

\* The commit re-checks that record against the name in the same block that renames. Adopted is the rule
\* this change replaces: recursive creation adopts whatever name is already there.

\* RecordedAfterWrite is the tempting half-fix: the directory is taken, but the recorded identity is the
\* one a lookup named after the write. NoRetry sabotages the retry only, keeping exclusive creation.

\* Result: the primary passes with no error over 512 distinct states. Adopted violates StagesInOwnDirectory
\* (13 states), NoRetry FreshNameOnTakenName (13 states), RecordedAfterWrite RecordIsHandleIdentity (330).

\* Review ratchet, PR #1918 thread 4507642574: covered = F1 (adoption of a taken name) and F2 (the record
\* taken from a lookup of the path after the write), the two halves of that row; added = none.

\* Gaps: F3 and F4 are model-side readings of the same two names rather than review rows; the
\* caller-supplied staging path, the retry count and the rights question stay outside the model.

\* Not modeled: one write cycle only; the caller-supplied staging path and its gate; the rights question
\* is an oracle; the retry count; the publish, its lock, its durability look and its report are outside.

\* Configs: StagingIdentityBinding.cfg (Taken) must pass. Must fail: .Adopted (StagesInOwnDirectory,
\* NarrowsOnlyOwnDirectory, FreshNameOnTakenName), .RecordedAfterWrite (PublishesWhatItStaged, RecordIsHandleIdentity), .NoRetry (FreshNameOnTakenName).

\* Cost: four configs, six TLC runs of under two seconds each, and four model corrections - the two above
\* plus two TLC syntax errors.

EXTENDS Naturals

Mode == "Taken"

CONSTANTS Files, MaxGen

\* An identity is a file and a generation together: id 2*(g-1)+1 names ("A",g), id 2*(g-1)+2 ("B",g);
\* two lookups agree only at the same generation. A swap gives the swapped file a new generation.
Ids == 1..(2 * MaxGen)
NOTASKED == 0 - 1
ord[f \in Files] == IF f = "A" THEN 1 ELSE 2
idOf[f \in Files, g \in 1..MaxGen] == 2 * (g - 1) + ord[f]

\* dirTaken: the generated staging name is occupied. attempted / retried: the writer tried, or did so under a
\* fresh name. dirOwner: who holds the name now. stagedDir: the directory the staged path lives in.

VARIABLES dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
          handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen

vars == <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
          handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen>>

ver[f \in Files] == idOf[f, gen[f]]

Init ==
  /\ dirTaken = FALSE
  /\ attempted = FALSE
  /\ retried = FALSE
  /\ dirOwner = "none"
  /\ stagedDir = "none"
  /\ narrowed = "none"
  /\ nameAnswers = "none"
  /\ fdFile = "none"
  /\ handleId = NOTASKED
  /\ pathId = 0
  /\ recorded = 0
  /\ wrote = "none"
  /\ published = "none"
  /\ committed = FALSE
  /\ failed = FALSE
  /\ refuted = FALSE
  /\ gen \in [Files -> 1..MaxGen]


\* The actor takes the staging name before this write does. Nothing else notices.
ActorSquats ==
  /\ dirTaken = FALSE
  /\ dirTaken' = TRUE
  /\ UNCHANGED <<attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
                handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen>>

\* The writer takes its staging directory. Adopted lets recursive creation adopt whatever name is there.
\* Taken retries under a fresh name, which a squat cannot hold. NoRetry reports the taken name as a failure.
CreateDir ==
  /\ attempted = FALSE
  /\ dirOwner = "none"
  /\ attempted' = TRUE
  /\ IF Mode = "Adopted"
     THEN /\ dirOwner' = IF dirTaken THEN "actor" ELSE "writer"
          /\ stagedDir' = IF dirTaken THEN "actor" ELSE "writer"
          /\ UNCHANGED <<dirTaken, retried, narrowed, nameAnswers, fdFile, handleId, pathId,
                        recorded, wrote, published, committed, failed, refuted, gen>>
     ELSE IF Mode = "NoRetry"
       THEN /\ IF dirTaken
              THEN /\ failed' = TRUE
                    /\ UNCHANGED <<dirTaken, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                                  fdFile, handleId, pathId, recorded, wrote, published, committed,
                                  refuted, gen>>
              ELSE /\ dirOwner' = "writer"
                    /\ stagedDir' = "writer"
                    /\ UNCHANGED <<dirTaken, retried, narrowed, nameAnswers, fdFile, handleId,
                                  pathId, recorded, wrote, published, committed, failed, refuted, gen>>
     ELSE /\ dirOwner' = "writer"
          /\ stagedDir' = "writer"
          /\ retried' = dirTaken
          /\ UNCHANGED <<dirTaken, narrowed, nameAnswers, fdFile, handleId, pathId, recorded,
                        wrote, published, committed, failed, refuted, gen>>

\* chmodSync on the name that answers: it follows a link and it narrows whatever the name holds,
\* including a directory this write did not create.
NarrowDir ==
  /\ dirOwner # "none"
  /\ narrowed = "none"
  /\ narrowed' = dirOwner
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, nameAnswers, fdFile, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted, gen>>

\* The staged file is made inside the directory that answers the name. In an adopted directory the
\* file that lands there is the actor's.
StageFile ==
  /\ stagedDir # "none"
  /\ nameAnswers = "none"
  /\ nameAnswers' = IF stagedDir = "writer" THEN "A" ELSE "B"
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, fdFile, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted, gen>>

\* The actor puts their own file at the staged name, and the name answers a new generation of it.
\* The rights question is an oracle: who may rename inside the staging directory is outside this model.
ActorSwaps ==
  /\ nameAnswers # "none"
  /\ gen["B"] < MaxGen
  /\ nameAnswers' = "B"
  /\ gen' = [gen EXCEPT !["B"] = @ + 1]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, fdFile, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted>>

\* The descriptor's own identity lookup. It reads through the handle, so a later swap of the name
\* cannot change its answer.
FstatHandle ==
  /\ nameAnswers # "none"
  /\ fdFile = "none"
  /\ fdFile' = nameAnswers
  /\ handleId' = ver[nameAnswers]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                pathId, recorded, wrote, published, committed, failed, refuted, gen>>

\* The bytes, written through that descriptor.
WriteBytes ==
  /\ fdFile # "none"
  /\ wrote = "none"
  /\ wrote' = fdFile
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, pathId, recorded, published, committed, failed, gen, refuted>>

\* The identity a lookup of the staged name answers now, which is a question about the name and
\* not about the descriptor.
PathLookUp ==
  /\ nameAnswers # "none"
  /\ pathId = 0
  /\ pathId' = ver[nameAnswers]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, recorded, wrote, published, committed, failed, gen, refuted>>

\* The refusal the shipped rule makes when the descriptor's identity and the path's answer
\* disagree: the write reports a failure and records nothing.
Refuse ==
  /\ handleId \in Ids
  /\ pathId \in Ids
  /\ handleId # pathId
  /\ failed' = TRUE
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
                handleId, pathId, recorded, wrote, published, committed, gen, refuted>>

\* The record. Taken records the identity the descriptor reported, and only when a lookup of the staged
\* name answers the same identity. RecordedAfterWrite records the one a lookup named. Adopted like the shipped rule.
Record ==
  /\ wrote # "none"
  /\ recorded = 0
  /\ failed = FALSE
  /\ IF Mode = "RecordedAfterWrite"
     THEN /\ pathId \in Ids
           /\ recorded' = pathId
     ELSE /\ handleId \in Ids
           /\ pathId \in Ids
           /\ handleId = pathId
           /\ recorded' = handleId
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
                handleId, pathId, wrote, published, committed, failed, gen, refuted>>

\* The commit: the re-check and the rename are one block in the code, so they are one action here. The
\* identity recorded for the staged name is compared against what a lookup of that name answers now.
Commit ==
  /\ recorded # 0
  /\ nameAnswers # "none"
  /\ refuted = FALSE
  /\ IF recorded = ver[nameAnswers]
     THEN /\ published' = nameAnswers
           /\ committed' = TRUE
           /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                         fdFile, handleId, pathId, recorded, wrote, failed, gen>>
     ELSE /\ failed' = TRUE
           /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                         fdFile, handleId, pathId, recorded, wrote, published, committed, gen>>
  /\ refuted' = TRUE
Next ==
  \/ ActorSquats
  \/ CreateDir
  \/ NarrowDir
  \/ StageFile
  \/ ActorSwaps
  \/ FstatHandle
  \/ WriteBytes
  \/ PathLookUp
  \/ Refuse
  \/ Record
  \/ Commit

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ dirTaken \in BOOLEAN
  /\ attempted \in BOOLEAN
  /\ retried \in BOOLEAN
  /\ dirOwner \in {"none", "writer", "actor"}
  /\ stagedDir \in {"none", "writer", "actor"}
  /\ narrowed \in {"none", "writer", "actor"}
  /\ nameAnswers \in Files \cup {"none"}
  /\ fdFile \in Files \cup {"none"}
  /\ handleId \in Ids \cup {0, NOTASKED}
  /\ pathId \in Ids \cup {0}
  /\ recorded \in Ids \cup {0}
  /\ wrote \in Files \cup {"none"}
  /\ published \in Files \cup {"none"}
  /\ committed \in BOOLEAN
  /\ failed \in BOOLEAN
  /\ refuted \in BOOLEAN
  /\ gen \in [Files -> 1..MaxGen]

\* F1 and F2: what the commit published is the file this write wrote, judged by identity, so an
\* actor's swap of the staged name shows up as a different generation rather than as the same name.
PublishesWhatItStaged ==
  committed /\ published \in Files => ver[published] = ver[wrote]

\* F2: the identity recorded for the staged name is the one the descriptor reported, so a lookup
\* of the name cannot buy a record for a file the write did not open.
RecordIsHandleIdentity ==
  recorded # 0 => recorded = handleId

\* F1: the write never stages into a directory somebody else holds.
StagesInOwnDirectory ==
  stagedDir # "actor"

\* F3: the only directory whose rights this write narrowed is one it created.
NarrowsOnlyOwnDirectory ==
  narrowed # "actor"

\* F4: a name the actor took is replaced by a fresh one the writer stages into, or reported as a
\* failure. Vacuous where no name was ever taken and nothing was attempted.
FreshNameOnTakenName ==
  dirTaken /\ attempted => stagedDir = "writer"

====

