---- MODULE StagingIdentityBinding ----
\* Functions: the two names an approved write publishes through - the private staging directory it
\* takes inside the target's parent, and the staged file inside that directory.

\* Source: the creation the writer performs (safeWriteText's _stagingDir), the descriptor it opens the
\* staged file through, the identity it records for that name, and the commit rename that publishes.

\* Sink: the file the target names after the commit. An actor who can rename entries in the target's
\* parent, and who the rights question leaves a way in beside the staged file, is the whole hazard.

\* So squat, create, narrow, stage, write, swap, handle lookup, path lookup, refuse, record, commit and
\* the rename are twelve actions; SplitCommit opens room between the re-check and the rename.

\* A generation moves only with the actor's swap, never as a bump of the writer's own file.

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

\* Modes name the code, not the model. Taken is the proposed rule: creation is exclusive, a taken name is
\* retried under a fresh one, and the record needs the descriptor's identity and a lookup to agree.

\* SplitCommit splits the commit's re-check from the rename, so the actor can swap between them. Adopted
\* adopts a taken name; RecordedAfterWrite records a lookup's answer; NoRetry reports a taken name.

\* Result: primary passes with 476 distinct states (1162 generated, depth 11). Adopted violates
\* StagesInOwnDirectory (13, 13, 3); NoRetry FreshNameOnTakenName (13, 13, 3); RecordedAfterWrite
\* RecordIsHandleIdentity (168, 281, 6); SplitCommit PublishesWhatItStaged (460, 1102, 10); TwoSwaps
\* RecordIsHandleIdentity (346, 558, 6).
\* Ratchet: PR #1918 thread 4507642574 covered F1 and F2; PR #2958 threads 5016111697, 5016111704,
\* and 5102387383 added SplitCommit, frozen identity compares, and StageFile binding fdFile.

\* Gaps and not modeled: F3 and F4 are model-side readings; one write cycle only; the staging path, the
\* retry count, the rights question (an oracle), the publish's lock and the commit block's atomicity.

\* Configs: StagingIdentityBinding.cfg (Taken) must pass. Must fail: .Adopted (StagesInOwnDirectory),
\* .NoRetry (FreshNameOnTakenName), .RecordedAfterWrite (RecordIsHandleIdentity), .SplitCommit (PublishesWhatItStaged), .TwoSwaps (RecordIsHandleIdentity).

\* Cost: six configs, six TLC runs of under two seconds each, and four model corrections - the two above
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
           handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId

vars == <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
           handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>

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
  /\ checked = FALSE /\ pubId = 0
  /\ gen \in [Files -> 1..MaxGen]


\* The actor takes the staging name before this write does. Nothing else notices.
ActorSquats ==
  /\ dirTaken = FALSE
  /\ dirTaken' = TRUE
  /\ UNCHANGED <<attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
                handleId, pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>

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
                        recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>
     ELSE IF Mode = "NoRetry"
       THEN /\ IF dirTaken
              THEN /\ failed' = TRUE
                    /\ UNCHANGED <<dirTaken, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                                  fdFile, handleId, pathId, recorded, wrote, published, committed,
                                  refuted, gen, checked, pubId>>
              ELSE /\ dirOwner' = "writer"
                    /\ stagedDir' = "writer"
                    /\ UNCHANGED <<dirTaken, retried, narrowed, nameAnswers, fdFile, handleId,
                                  pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>
     ELSE /\ dirOwner' = "writer"
          /\ stagedDir' = "writer"
          /\ retried' = dirTaken
          /\ UNCHANGED <<dirTaken, narrowed, nameAnswers, fdFile, handleId, pathId, recorded,
                        wrote, published, committed, failed, refuted, gen, checked, pubId>>

\* chmodSync on the name that answers: it follows a link and it narrows whatever the name holds,
\* including a directory this write did not create.
NarrowDir ==
  /\ dirOwner # "none"
  /\ narrowed = "none"
  /\ narrowed' = dirOwner
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, nameAnswers, fdFile, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>

\* The staged file is created and opened inside the directory that answers the name. In an adopted
\* directory the file that lands there is the actor's.
StageFile ==
  /\ stagedDir # "none"
  /\ nameAnswers = "none"
  /\ nameAnswers' = IF stagedDir = "writer" THEN "A" ELSE "B"
  /\ fdFile' = IF stagedDir = "writer" THEN "A" ELSE "B"
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>

\* The actor puts their own file at the staged name, and the name answers a new generation of it.
\* The rights question is an oracle: who may rename inside the staging directory is outside this model.
ActorSwaps ==
  /\ nameAnswers # "none"
  /\ gen["B"] < MaxGen
  /\ nameAnswers' = "B"
  /\ gen' = [gen EXCEPT !["B"] = @ + 1]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, fdFile, handleId,
                pathId, recorded, wrote, published, committed, failed, refuted, checked, pubId>>

\* The descriptor's own identity lookup. It reads through the handle bound at StageFile, so a later
\* swap of the name cannot change its answer.
FstatHandle ==
  /\ fdFile # "none"
  /\ handleId = NOTASKED
  /\ handleId' = ver[fdFile]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, pathId, recorded, wrote, published, committed, failed, refuted, gen, checked, pubId>>

\* The bytes, written through that descriptor.
WriteBytes ==
  /\ fdFile # "none"
  /\ wrote = "none"
  /\ wrote' = fdFile
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, pathId, recorded, published, committed, failed, gen, refuted, checked, pubId>>

\* The identity a lookup of the staged name answers now, which is a question about the name and
\* not about the descriptor.
PathLookUp ==
  /\ nameAnswers # "none"
  /\ pathId = 0
  /\ pathId' = ver[nameAnswers]
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, recorded, wrote, published, committed, failed, gen, refuted, checked, pubId>>

\* The refusal the Taken rule makes when the descriptor's identity and the path's answer
\* disagree: the write reports a failure and records nothing.
Refuse ==
  /\ handleId \in Ids
  /\ pathId \in Ids
  /\ handleId # pathId
  /\ failed' = TRUE
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers, fdFile,
                handleId, pathId, recorded, wrote, published, committed, gen, refuted, checked, pubId>>

\* The record. Taken records the identity the descriptor reported, and only when a lookup of the staged
\* name answers the same identity. RecordedAfterWrite records the one a lookup named. Adopted records like Taken.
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
                handleId, pathId, wrote, published, committed, failed, gen, refuted, checked, pubId>>

\* The commit: SplitCommit stops at the re-check and leaves the rename to Publish; every other mode
\* compares the record with a lookup of that name and renames in the one block the code uses.
Commit ==
  /\ recorded # 0
  /\ nameAnswers # "none"
  /\ refuted = FALSE
  /\ IF recorded = ver[nameAnswers]
     THEN /\ IF Mode = "SplitCommit"
            THEN /\ checked' = TRUE /\ UNCHANGED <<published, pubId, committed, failed>>
            ELSE /\ published' = nameAnswers /\ pubId' = ver[nameAnswers] /\ committed' = TRUE
                 /\ checked' = FALSE /\ UNCHANGED <<failed>>
     ELSE /\ failed' = TRUE /\ checked' = FALSE /\ UNCHANGED <<published, pubId, committed>>
  /\ refuted' = TRUE
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, pathId, recorded, wrote, gen>>

\* The rename: SplitCommit runs it only after the re-check left the flag set; it freezes the name's answer.
Publish ==
  /\ checked /\ nameAnswers # "none"
  /\ published' = nameAnswers /\ pubId' = ver[nameAnswers] /\ committed' = TRUE /\ checked' = FALSE
  /\ UNCHANGED <<dirTaken, attempted, retried, dirOwner, stagedDir, narrowed, nameAnswers,
                fdFile, handleId, pathId, recorded, wrote, failed, refuted, gen>>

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
  \/ Publish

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
  /\ refuted \in BOOLEAN /\ checked \in BOOLEAN /\ pubId \in Ids \cup {0}
  /\ gen \in [Files -> 1..MaxGen]

\* F1 and F2: what the commit published is the file this write wrote, judged by the identity frozen at
\* publish against the identity frozen at open, so a swap shows up as a generation move, not the same name.
PublishesWhatItStaged ==
  committed /\ published \in Files => pubId = handleId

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
