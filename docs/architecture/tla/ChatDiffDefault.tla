---- MODULE ChatDiffDefault ----
\* Purpose: the chat-diff default - the readers of the PREVENT_FOCUS_DISRUPTION experiment and the shared experiment default.
\*
\* Source: the stored experiments map value for the key and experimentDefault in src/shared/experiments.ts; experiments.isEnabled is on main; the default flip { enabled: false } -> { enabled: true } is branch-only (feat/l2-chat-diff-default @ 94438b52ee, #1384).
\*
\* Sink: each write tool's approval-path decision: saveDirectly (chat-diff path) versus the diff-editor open/saveChanges path.
\*
\*  F1 A reader resolves the experiment differently from the shared default, so new installs get the diff-editor path while other installs get the chat-diff path.
\*  F2 A stored explicit false is silently migrated, so an install that ever saved the settings form flips to the chat-diff path against its stored choice.
\*
\* Invariants: F1 OneDefaultAcrossReaders.  F2 StoredValueWins.
\*
\* EXPECTED: base cfg passes; SplitDefault violates OneDefaultAcrossReaders; MigrateStored violates StoredValueWins.
\* Configs: ChatDiffDefault.cfg (Mode=Fixed) plus sabotages .SplitDefault and .MigrateStored; the stored value is a variable, so every cfg covers all three stored states.
\*
\* Ratchet: 0 covered, 0 added, 0 gap; no review round yet. Threads: the experiments-default and edit-file-tool rows covered; the SettingsView row a gap (follow-up #2157).
\* Adjacency: CommandApprovalDisplay.tla, CliApprovalPolicy.tla, CheckpointCadence.tla and ChangeCardDetail.tla are related families, not extensions; this module owns only the default and the reader rules.
\*
\* Result: base cfg passes with 586 states (192 distinct); each variant fails exactly its assigned invariant.
\* Cost: the base run takes 0.7 s and generates 586 states.
EXTENDS Integers, FiniteSets

\* Model-checking modes live in ChatDiffDefaultMC.
Mode == "Fixed"

Readers == {"WriteToFile", "Edit", "EditFile", "SearchReplace", "ApplyPatch", "ApplyDiff"}
StoredValues == {"absent", "true", "false"}

VARIABLES stored, readerSaw, path
vars == <<stored, readerSaw, path>>

\* The shared experiment default: #1384 flips it to true.
Default == TRUE

\* experiments.isEnabled: the stored value wins; unset falls back to the shared default.
\* MigrateStored treats a stored false as unset (the migration the PR does not do).
isEnabled(v) ==
  IF Mode = "MigrateStored" THEN
    IF v = "false" THEN Default
    ELSE IF v = "true" THEN TRUE
    ELSE Default
  ELSE
    IF v = "absent" THEN Default
    ELSE IF v = "true" THEN TRUE
    ELSE FALSE

\* The default a reader applies when the stored value is absent. SplitDefault keeps the old
\* default false for one reader, so readers disagree on unset.
DefaultFor(r) == IF Mode = "SplitDefault" THEN (IF r = "ApplyDiff" THEN FALSE ELSE TRUE) ELSE TRUE

resolve(r) ==
  IF Mode = "SplitDefault" THEN
    IF stored = "absent" THEN DefaultFor(r) ELSE isEnabled(stored)
  ELSE
    isEnabled(stored)

Init ==
  /\ stored = "absent"
  /\ readerSaw = [r \in Readers |-> "unread"]
  /\ path = "unread"

\* One reader resolves the experiment and routes its approval path. The stored map is set once,
\* before the first read, so a read never sees a stored value change underneath it.
Read(r) ==
  /\ readerSaw[r] = "unread"
  /\ readerSaw' = [readerSaw EXCEPT ![r] = IF resolve(r) THEN "true" ELSE "false"]
  /\ path' = IF resolve(r) THEN "chatDiff" ELSE "diffEditor"
  /\ UNCHANGED stored

SetStored ==
  /\ readerSaw = [r \in Readers |-> "unread"]
  /\ stored' \in StoredValues
  /\ UNCHANGED <<readerSaw, path>>

Next ==
  (\E r \in Readers : Read(r)) \/ SetStored

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ stored \in StoredValues
  /\ readerSaw \in [Readers -> {"unread", "true", "false"}]
  /\ path \in {"unread", "chatDiff", "diffEditor"}

\* F1: every reader that has read resolves the experiment to the same value.
OneDefaultAcrossReaders ==
  \A a, b \in Readers : readerSaw[a] # "unread" /\ readerSaw[b] # "unread" => readerSaw[a] = readerSaw[b]

\* F2: a stored true or false wins; a stored false is never migrated to the new default.
StoredValueWins ==
  \A r \in Readers : readerSaw[r] = "unread" \/
    ((stored = "false" => readerSaw[r] = "false") /\
     (stored = "true" => readerSaw[r] = "true"))
====
