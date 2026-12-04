---- MODULE StagingIdentityBinding ----
\* Models the two names an approved write publishes through: the private staging directory it
\* takes inside the target's parent, and the staged file inside that directory. Source: the
\* creation the writer performs (safeWriteText's _stagingDir), the descriptor it opens the staged
\* file through, the identity it records for that name, and the commit rename that publishes
\* whatever the staged name answers. Sink: the file the target names after the commit.
\* An actor who can rename entries in the target's parent, and who the rights question leaves a
\* way in beside the staged file, is the whole hazard, so squat, create, narrow, stage, swap,
\* handle lookup, path lookup, refuse, record and commit are twelve actions with room between
\* them, the commit carrying the re-check because the code's gate and rename are one block. A generation changes only when the actor swaps, so an identity that moves is the
\* actor's move rather than an unexplained bump of the writer's own file.
\* Everything else is an oracle: the mode bits, the umask, the Windows DACL narrowing, the
\* advisory lock, the caller-supplied staging path, and the backup and restore steps.

\* Failures this change must prevent, one sentence each:
\*   F1 An actor takes the staging name before the writer does, and the writer stages into a
\*      directory it did not create, so what it publishes is whatever that actor leaves at the
\*      staged name.
\*   F2 The identity recorded for the staged name is taken from a lookup of the path after the
\*      write, so a file the actor put at that name before the lookup is recorded as the writer's
\*      own and the commit publishes it.
\*   F3 The writer narrows the rights of a directory it did not create, because chmodSync follows
\*      whatever the adopted name answers.
\*   F4 A taken staging name ends the write instead of being replaced by a fresh name, so an actor
\*      who can squat names stops every write into the target's directory.

\* Invariants, each the opposite of one failure: PublishesWhatItStaged (F1, F2),
\* RecordIsHandleIdentity (F2), StagesInOwnDirectory (F1), NarrowsOnlyOwnDirectory (F3),
\* FreshNameOnTakenName (F4).

\* Modes name the code, not the model: Taken is the shipped rule - creation is exclusive, a taken
\* name is retried under a fresh one, the record is made only when the identity the descriptor
\* reported is the identity a lookup of the staged name answers, which is a different question and
\* answers it by refusing otherwise, and the commit re-checks that record against the name in the
\* same block that renames. Adopted is the rule this change replaces: recursive creation adopts whatever
\* name is already there. RecordedAfterWrite is the tempting half-fix - the directory is taken, but
\* the recorded identity is the one a lookup of the path named after the write, which is the same
\* question asked twice and answers a swap that landed before the record. NoRetry sabotages the
\* retry only, keeping exclusive creation.

\* Expected before the run (written before running any config, after reading the review row that
\* asked for the staging directory to be protected through publication): the primary is clean,
\* because Record refuses unless the descriptor's identity and the path's answer agree, so
\* PublishesWhatItStaged and RecordIsHandleIdentity hold by the shape of that refusal rather than
\* by luck, and their non-vacuity comes from the variants. Expected for Adopted:
\* StagesInOwnDirectory, NarrowsOnlyOwnDirectory and FreshNameOnTakenName, because adoption is the
\* whole move; PublishesWhatItStaged may hold there, since a writer that stages into the actor's
\* directory writes the actor's file and publishes the same identity back. Expected for
\* RecordedAfterWrite: PublishesWhatItStaged and RecordIsHandleIdentity, because a swap that lands
\* before the record is recorded as the actor's file and re-checked against itself. Expected for
\* NoRetry: FreshNameOnTakenName and nothing else.
\* Expected null result: no variant violates an invariant its Configs sentence does not assign it,
\* and no run publishes a file whose identity is not the one the write wrote through.

\* Actual after the run (./check.sh StagingIdentityBinding, TLA+ tools 2.19, 2026-12-05): the
\* primary passes with no error over 512 distinct states, so all five invariants hold under the
\* shipped rule. Adopted violates StagesInOwnDirectory (13 states), NoRetry violates
\* FreshNameOnTakenName (13 states), RecordedAfterWrite violates RecordIsHandleIdentity (330
\* states) - each the first invariant TLC reached, so the further assignments in the Configs
\* sentence were not individually confirmed for those three. Two things the run found about the
\* model rather than the code: the first version had no pre-commit re-check, and it reported a
\* publication the shipped rule would not make; and with the re-check as its own action, an
\* actor's swap could land between the re-check and the rename, which the code does not allow
\* because the gate and the rename are one block. Both were model corrections, not tuned
\* invariants: the second version of the primary violated PublishesWhatItStaged until the commit
\* carried its own re-check.

\* Review ratchet (PR #1918, thread 4507642574, the row that asked for the staging directory to be
\* protected through publication): covered = F1 (adoption of a taken name) and F2 (the record
\* taken from a lookup of the path after the write), which are the two halves of that row; added
\* through the run = none, the first invariants were written before any config was run; gaps =
\* F3 and F4 are model-side readings of the same two names rather than rows the review raised,
\* and the caller-supplied staging path, the retry count and the rights question stay outside the
\* model as listed above.

\* Not modeled, and what each costs the reading above: one write cycle only, so a second write to
\* the same target is out of reach; the caller-supplied staging path and its own gate are outside,
\* so the model cannot tell a self-staged write from one safeWriteJson stages; the rights question
\* is an oracle, so an actor who can rename inside the writer's own directory is assumed rather
\* than shown, which is what the Windows narrowing and the 0o700 mode are for; the retry count is
\* outside, so a squat that never yields is reported as a failure rather than as eight attempts;
\* and the publish, its lock, its post-commit durability look and its report are outside, so a
\* wrong publication is shown as an identity the invariant names rather than as a caller being
\* told the wrong version.

\* Configs: StagingIdentityBinding.cfg (Taken) must pass. Must fail: .Adopted
\* (StagesInOwnDirectory, NarrowsOnlyOwnDirectory, FreshNameOnTakenName), .RecordedAfterWrite
\* (PublishesWhatItStaged, RecordIsHandleIdentity), .NoRetry (FreshNameOnTakenName).

\* Cost: one module of 323 lines, four configs, six TLC runs of under two seconds each, and four
\* model corrections - the two above plus two TLC syntax errors (a disjunction against a set
\* literal, and an action that left a variable unassigned). Writing the header's expected section
\* before the run cost more than the run did.

EXTENDS Naturals

CONSTANTS Mode, Files, MaxGen

\* An identity is a file and a generation together: id 2*(g-1)+1 names ("A",g) and
\* id 2*(g-1)+2 names ("B",g), so two lookups agree only if they saw the same file at the same
\* generation. A swap gives the swapped file a new generation, which is how a rename of one file
\* over another shows up as a different identity.
Ids == 1..(2 * MaxGen)
NOTASKED == 0 - 1
ord[f \in Files] == IF f = "A" THEN 1 ELSE 2
idOf[f \in Files, g \in 1..MaxGen] == 2 * (g - 1) + ord[f]

\* dirTaken: the generated staging name is already occupied, and stays a fact about that name.
\* attempted: the writer tried to create. retried: it did so under a fresh name after one answered
\* "already taken". dirOwner: who holds the staging name now. stagedDir: the directory the staged
\* path lives in. narrowed: whose directory had its rights narrowed. nameAnswers: the file the
\* staged name answers now. fdFile: the file the descriptor landed on. handleId: the identity the
\* descriptor's own lookup reported. pathId: the identity a lookup of the staged name answered.
\* recorded: the identity this write recorded for the staged name. wrote: the file whose bytes
\* were written. published: the file the target names after the commit. committed / failed: the
\* write published, or the write reported a failure.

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

\* The writer takes its staging directory. Adopted lets recursive creation adopt whatever name is
\* already there. Taken retries under a fresh name, which a squat cannot hold. NoRetry reports the
\* taken name as a failure. RecordedAfterWrite keeps the taken directory and is the shipped rule
\* for the directory half.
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
\* The rights question is an oracle: who may rename inside the staging directory is outside this
\* model, and the narrowing above exists precisely because the answer is not always "nobody".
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

\* The record. Taken records the identity the descriptor reported, and only when a lookup of the
\* staged name answers the same identity - the same question asked twice, which is how a swap
\* between the open and the record shows up as a refusal. RecordedAfterWrite records the one a
\* lookup of the path named, whatever the descriptor said. Adopted records what its descriptor
\* reported, like the shipped rule.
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

\* The commit: the re-check and the rename are one block in the code, so they are one action here.
\* The identity recorded for the staged name is compared against what a lookup of that name
\* answers now, and only an answer that agrees earns the publish. A model that let another action
\* land between the two reported a publication the shipped rule would not make, which is what the
\* first run of the primary reported.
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

