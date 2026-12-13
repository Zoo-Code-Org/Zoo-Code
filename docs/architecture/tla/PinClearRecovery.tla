---- MODULE PinClearRecovery ----
\* Models API.setConfiguration (src/extension/api.ts) when the per-view profile-pair
\* clear fails after the shared settings write already committed.

\* Target policy: the clear step, the NameOnlyCall branch and the four replay rows
\* live on vps2/f1c-webview-identity at cba84622f7; main 4095df1516 has none.

\* Source: a settings payload from an API caller plus the outcome of one durable write.
\* Sink: the shared store, the profile record, the mode mappings, the webview refresh and

\* this view's profile pair (the pin plus its settings snapshot).

\* Failure (PR 1552, review row 4784331782, Major, Data Integrity & Integration,
\* created 2026-12-03T12:00:25Z): "If clearing the sidebar pin fails, the caller receives

\* an error after the shared settings have changed. The profile save, mode mappings, and
\* webview refresh never run."

\* Invariant CommittedSettingsAreNotBlocked: once the shared settings are written, the
\* profile record write, the mode mappings and the refresh are never left unrun because a

\* per-view clear failed.
\* Invariant FailedClearIsReported: the call ends with a report exactly when a clear

\* attempt failed - never silent, never a phantom report.
\* Invariant RecoveryClaimIsHonest: the code never claims the pair is settled while the

\* pair still masks the shared store; an outstanding clear stays outstanding.

\* Modeled: which writes ran, whether the clear attempt failed, whether the code believes
\* the pair is settled, whether the pair follows the store, and the two payload branches.

\* Not modeled: the shared write failing, the record write failing, the mode-mapping write
\* failing, the key lists inside a report, the mutation queue, the secret store and the

\* retry transport. One call is one step: this model is about which writes end up run, not
\* about interleaving, which ProfileSelectionSettings.tla covers.

\* Variants (configs): the fixed model leaves all three flags FALSE. BlocksLater is the code
\* before the fix, where the failure aborts the call. Swallows keeps the writes and drops

\* the error. ClaimsDone records a failed clear as settled; no later call reads that flag.

\* Expected before the runs: BlocksLater violates CommittedSettingsAreNotBlocked; Swallows
\* violates FailedClearIsReported; ClaimsDone violates RecoveryClaimIsHonest. The fixed

\* model passes all three. A pass is a model result, not a proof about the code.

\* Actual after the runs: check.sh reports RC=0. PinClearRecovery.cfg passes (43 states
\* generated, 7 distinct, depth 2). BlocksLater violates CommittedSettingsAreNotBlocked

\* (4 distinct): the trace is the failed clear with record, mappings and posted all unset.
\* Swallows violates FailedClearIsReported (4 distinct): the writes ran and the failure

\* never reached the caller. ClaimsDone violates RecoveryClaimIsHonest (4 distinct): a
\* failed clear recorded as settled while the pair still masked the store. Each variant

\* config declares only its own invariant, so the fired invariant is unambiguous, and
\* every invariant fires in some variant, so none is vacuous.

\* Replay: BlocksLater is the measured red-before row "keeps the profile save, the mode
\* mappings and the refresh when the pin clear fails" (parent prod: 2 failed | 16 passed,

\* scratch-1552z/cellE-cornerB.log and cellE-cornerB2.log; the failure text is
\* "expected [ setValues, invalidate ] to deeply equal [ setValues, invalidate, ...]", so

\* the record write, the mode mappings and the post never ran). ClaimsDone and Swallows
\* have no code counterpart: the code reports the failure and does not claim the clear

\* done, which the row "retries the pin clear on the next call and reports the writes
\* without mode mappings" pins (green after: 19 passed, scratch-1552z/cellE-focused-green3.log).

\* Cost: the largest run is 43 states; each config finishes in well under one second
\* (java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC). Agent time is not measured.

\* Run: TLA_JAR=<jar> sh ./check.sh PinClearRecovery (from this folder).
\* Review ratchet (PR 1552, thread 4784331782): added (the three invariants above come

\* from this row, and the ordering fact - the clear runs before the record write - is
\* measured in extension/__tests__/api-configuration.spec.ts, not assumed); covered

\* PinClearRecovery covers what ProfileSelectionSettings.tla does not: a partial write
\* failure and its report.

\* Gap: the shared write, the record write and the mode-mapping write failing stay
\* outside this model.

\* Nor is a record write failing after the clear already failed: the record error
\* then reaches the caller, and the clear stays outstanding.

\* Review ratchet (PR 2959, thread 4932480634): 0 covered, 0 added, 1 gap. Gap: the
\* model does not decide whether a later call retries the clear; no action reads

\* recoverySettled before it runs, so the retry claim is removed from this header.

\* Ratchet (PR 2959, thread 5015448830): 1 added (the target marker), 0 covered, 0 gap.
\* The four replay rows and the clear step are measured at cba84622f7.

\* MC: the base cfg drops the flag assignments; each variant maps one flag to TRUE through
\* PinClearRecoveryMC. The body holds the FALSE defaults as operator definitions.

EXTENDS Integers, Sequences, FiniteSets

BlocksLater == FALSE    \* TRUE: the failure aborts the call (the code before the fix).
Swallows == FALSE       \* TRUE: the writes run and the failure is dropped.
ClaimsDone == FALSE     \* TRUE: a failed clear is recorded as settled.

VARIABLES shared,            \* "unset" | "written": the shared settings write.
          record,            \* "unset" | "written": the profile record write.
          mappings,          \* "unset" | "written": the mode mappings write.
          posted,            \* TRUE: the state was posted to the view.
          reported,          \* TRUE: the call ended with a write report.
          attemptFailed,     \* TRUE: this call attempted the clear and it failed.
          recoverySettled,   \* TRUE: the code believes nothing is outstanding about the pair.
          pairFollowsStore,  \* TRUE: this view serves the shared store, not an old pair.
          branch,            \* "explicit" | "nameOnly": what the payload named.
          hasMappings        \* TRUE: the payload named mode mappings.

vars == <<shared, record, mappings, posted, reported, attemptFailed,
          recoverySettled, pairFollowsStore, branch, hasMappings>>

\* A fresh view: it serves a pinned profile pair over the shared store, and nothing of
\* this call has run.
Init ==
  /\ shared = "unset"
  /\ record = "unset"
  /\ mappings = "unset"
  /\ posted = FALSE
  /\ reported = FALSE
  /\ attemptFailed = FALSE
  /\ recoverySettled = FALSE
  /\ pairFollowsStore = FALSE
  /\ branch = "explicit"
  /\ hasMappings = FALSE

\* A payload that names provider settings: the shared write, then the clear, then the
\* record write. The clear outcome is nondeterministic, which is the point of the row.
ExplicitCall(outcome) ==
  /\ outcome \in {"ok", "failed"}
  /\ branch' = "explicit"
  /\ hasMappings' \in BOOLEAN
  /\ shared' = "written"
  /\ IF outcome = "failed"
       THEN /\ attemptFailed' = TRUE
             /\ pairFollowsStore' = FALSE
             /\ recoverySettled' = ClaimsDone
             /\ IF BlocksLater
                  THEN /\ record' = "unset"
                        /\ mappings' = "unset"
                        /\ posted' = FALSE
                        /\ reported' = TRUE
                  ELSE IF Swallows
                       THEN /\ record' = "written"
                             /\ mappings' = (IF hasMappings' THEN "written" ELSE "unset")
                             /\ posted' = TRUE
                             /\ reported' = FALSE
                       ELSE /\ record' = "written"
                             /\ mappings' = (IF hasMappings' THEN "written" ELSE "unset")
                             /\ posted' = TRUE
                             /\ reported' = TRUE
       ELSE /\ attemptFailed' = FALSE
             /\ recoverySettled' = TRUE
             /\ pairFollowsStore' = TRUE
             /\ record' = "written"
             /\ mappings' = (IF hasMappings' THEN "written" ELSE "unset")
             /\ posted' = TRUE
             /\ reported' = FALSE

\* A payload that names only a profile: the activation carries the new pair, so no clear
\* is attempted and nothing can block the writes behind it. No record write happens.
NameOnlyCall ==
  /\ branch' = "nameOnly"
  /\ hasMappings' \in BOOLEAN
  /\ shared' = "written"
  /\ record' = "unset"
  /\ mappings' = (IF hasMappings' THEN "written" ELSE "unset")
  /\ posted' = TRUE
  /\ reported' = FALSE
  /\ attemptFailed' = FALSE
  /\ recoverySettled' = TRUE
  /\ pairFollowsStore' = TRUE

Next ==
  (\E outcome \in {"ok", "failed"} :
     /\ ExplicitCall(outcome))
  \/ NameOnlyCall

Spec == Init /\ [][Next]_vars

\* Invariant 1. A committed shared write is never the last write the payload asked for.
CommittedSettingsAreNotBlocked ==
  shared = "written" =>
     /\ (branch = "explicit") => record = "written"
     /\ hasMappings => mappings = "written"
     /\ posted

\* Invariant 2. A failed clear always reaches the caller, and no other end reports.
FailedClearIsReported == reported = attemptFailed

\* Invariant 3. The code never claims the pair is settled while it still masks the store.
RecoveryClaimIsHonest == recoverySettled => pairFollowsStore

====
