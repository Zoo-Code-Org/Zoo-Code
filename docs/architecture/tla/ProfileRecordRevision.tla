---- MODULE ProfileRecordRevision ----
\* Models the profile write revision in src/core/config/ProviderSettingsManager.ts and the
\* rollback replay in src/extension/api.ts. Source: one view saves a profile, another view

\* saves the same profile through the same store, the first view rolls its mutation back
\* and replays the settings to the views pinned to that profile. Sink: the record in the

\* shared store, and the settings a pinned sibling installs.
\* Failures this change must prevent, one sentence each:

\* F1 A rollback quotes the pair it read before its own save, so a record that nobody
\*    superseded is left unrestored.

\* F2 A rollback puts its captured record back over a newer write. A re-save with identical
\*    values looks like no write at all when only values are compared.

\* F3 A rollback restores its captured record and advances its revision, so a reader that
\*    captured that record goes on treating it as stale.

\* F4 An overlay install carries a snapshot read before a newer save, so a pinned view shows
\*    settings the store no longer holds.

\* Invariants, each the opposite of one failure: ReplayOfCapturedRecord (F1),
\* NewerWriteSurvives (F2), RestoreKeepsCapturedRevision (F3), InstalledMatchesStore (F4).

\* TypeOK is the state rule. Source and sink functions: saveConfig exists in
\* ProviderSettingsManager.ts at this head but computes no revision.

\* readProfileRecordState, restoreProfileRecord and
\* refreshViewLocalStateForUpdatedProfile are branch-only:

\* vps2/f6-e2e-viewstate @ c88de490d9, NOT on main. Modes: Claim is the
\* target policy, not the shipped one - ownership is the pair read back from

\* the record after the save, and the install re-reads it. Quoted trusts the
\* pair captured before the save. Implementation checks remain pending.

\* Values compares stored values only, the case rule R5 of issue 2488 could not settle.
\* Sabotage constants: RestoreBumps advances the restored revision; TrustRead installs

\* without re-reading the record.
\* Expected before the run: Claim holds all four. Quoted fails ReplayOfCapturedRecord.

\* Values fails NewerWriteSurvives. RestoreBumps fails RestoreKeepsCapturedRevision.
\* TrustRead fails InstalledMatchesStore. A record written before the revision existed is

\* read at the shared default, so a run with no competing write must still restore it.
\* Actual findings: the Claim run holds all four invariants (68 distinct states). Each probe

\* reaches the violation it names. Other invariants can also fail.
\* Quoted breaks ReplayOfCapturedRecord (20 states): a pair quoted before the save is older

\* than the pair the save stored, so the restore is refused although no write superseded it.
\* Values breaks NewerWriteSurvives (13 states): a re-save with identical values passes a

\* value test, so the rollback clears a newer write. RestoreBumps breaks
\* RestoreKeepsCapturedRevision (8 states): the restored record reads as stale to a reader

\* that captured it. TrustRead breaks InstalledMatchesStore (47 states): an install after a
\* newer save ships settings the store no longer holds.

\* No counterexample was dropped as a false alarm: the four traces are the four code paths the
\* vitest rows in this cell pin. Null result: the target policy matched the model,

\* so the finding is the sabotage evidence for each guard, not a new bug in the code.
\* Cost: five TLC runs take 4.9 seconds of wall clock in total (TLC 2.19, one worker, WSL).

\* The base run takes 1.2 seconds and 77 states generated; each probe takes under 1 second.
\* Agent time is not measured.

\* Review: PR 1565 thread 4648093359. Findings: 3 covered (F1, F2, F4 are the three asks in
\* that thread), 1 added (F3, the restored revision, from the same thread's first sentence),

\* 1 gap (the view-local mutation queue that orders the install against a sibling's own
\* save is not modeled in this file). SiblingOverlayOwnership.tla, added in the same cell

\* of the same thread, models that queue with its commit-time pair check, so the gap this
\* cell declared is closed outside this file; the ClineProvider rows named here as its

\* pins are covered directly there. This file keeps the gap in its own count: its model
\* still has no queue.

\* Review ratchet (PR 2959, threads 4932480648, 4932480657, 4932480697): 2 covered
\* (the target-policy and probe rows), 1 added (the bounds left the body for the MC layer), 0 gap.

\* Property test: the vitest rows named in the commit body are the tests for F1 to F4. No
\* fuzz harness exists for the profile store, so the spec records that as a gap.

\* Configs: ProfileRecordRevision.cfg must pass. Must fail: .ReadsQuotingStaleRevision,
\* .IdenticalValueResave, .RestorePreservesRevision, .PublishAfterNewerSave.

\* Not modeled: a second profile name, secret storage, the webview, and a write that lands
\* after the install (the next refresh sees that value). The mutation queue lives in

\* SiblingOverlayOwnership.tla.
\* Gap (revision reuse after restore): after capture (p, 0, c), save (p, 1, n), restore

\* (p, 0, c), and a later write (p, 1, v), the pair (p, 1) names two values. This file does
\* not prevent that reuse or check it; SiblingOverlayOwnership.tla models the restore
\* lowering step and fails InstalledMatchesStore when RestoreBumps is FALSE.

\* MC: the base cfg drops the mode assignments; each variant maps Mode, RestoreBumps or
\* TrustRead through ProfileRecordRevisionMC. The body holds the mode defaults; the

\* bounds are constants in the body, valued in the MC module and bound by each cfg.

EXTENDS Naturals

Mode == "Claim"
RestoreBumps == FALSE
TrustRead == FALSE

DefaultRev == 0
CONSTANTS MaxWrites, Vals, Ids
Nil == "none"
RecordDomains == [ id: Ids \cup {Nil}, rev: 0..MaxWrites, val: Vals \cup {Nil} ]

VARIABLES store, cap, captured, own, newer, newerOwner, plan, restored, snapVal, snapSet,
          phase, writes
vars == <<store, cap, captured, own, newer, newerOwner, plan, restored, snapVal, snapSet,
          phase, writes>>

\* Init holds a record written before the write revision existed. A reader materializes the
\* shared default for it, so the model starts at that number.
Init ==
  /\ store = [ id |-> "p", rev |-> DefaultRev, val |-> "c" ]
  /\ cap = [ id |-> Nil, rev |-> DefaultRev, val |-> Nil ]
  /\ own = [ id |-> Nil, rev |-> DefaultRev, val |-> Nil ]
  /\ newer = [ id |-> Nil, rev |-> DefaultRev ]
  /\ plan = [ id |-> Nil, rev |-> DefaultRev, val |-> Nil ]
  /\ captured = FALSE /\ newerOwner = FALSE /\ restored = FALSE
  /\ snapVal = Nil /\ snapSet = FALSE
  /\ phase = 0 /\ writes = 0

\* readProfileRecordState: the caller captures the stored id, revision and settings.
Capture ==
  /\ phase = 0
  /\ phase' = 1
  /\ cap' = store
  /\ captured' = TRUE
  /\ UNCHANGED <<store, own, newer, newerOwner, plan, restored, snapVal, snapSet, writes>>

\* saveConfig: the store computes the revision. The number in the payload never wins.
Save ==
  /\ phase = 1
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ phase' = 2
  /\ store' = [ id |-> store.id, rev |-> store.rev + 1, val |-> "n" ]
  /\ own' = [ id |-> store.id, rev |-> store.rev + 1, val |-> "n" ]
  /\ UNCHANGED <<cap, captured, newer, newerOwner, plan, restored, snapVal, snapSet>>

\* A competing view writes through its own manager instance: same store, revision computed
\* the same way. The value may be the one this call wrote (an identical re-save) or another.
OtherWrite ==
  /\ phase \in {2, 3}
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ \E v \in Vals : store' = [ id |-> store.id, rev |-> store.rev + 1, val |-> v ]
  /\ newer' = [ id |-> store.id, rev |-> store.rev + 1 ]
  /\ newerOwner' = TRUE
  /\ UNCHANGED <<cap, captured, own, plan, restored, snapVal, snapSet, phase>>

\* The competing view deleted the record and saved the name again. The new record restarts
\* at one write above the shared default under a different id.
Recreate ==
  /\ phase = 2
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ store' = [ id |-> "q", rev |-> DefaultRev + 1, val |-> "o" ]
  /\ newer' = [ id |-> "q", rev |-> DefaultRev + 1 ]
  /\ newerOwner' = TRUE
  /\ UNCHANGED <<cap, captured, own, plan, restored, snapVal, snapSet, phase>>

\* The pair the rollback checks the record against. Claim uses the pair read back after its
\* save; Quoted reuses the pair captured before the save, which its own save already moved.
CheckPair == IF Mode = "Quoted" THEN cap ELSE own
\* The record the restore writes is the one it captured, with its own revision. RestoreBumps
\* moves that number one up.
RestoredRev == IF RestoreBumps THEN cap.rev + 1 ELSE cap.rev
Owns ==
  CASE Mode = "Values" -> store.val = CheckPair.val
    [] OTHER           -> store.id = CheckPair.id /\ store.rev = CheckPair.rev

\* restoreProfileRecord: the compensation writes the captured record back only while the
\* record still carries the pair it checks. On a refusal it plans the value it observed.

CompensateRestore ==
  /\ phase = 2
  /\ Owns
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ restored' = TRUE
  /\ plan' = [ id |-> cap.id, rev |-> RestoredRev, val |-> cap.val ]
  /\ store' = plan'
  /\ phase' = 3
  /\ UNCHANGED <<cap, captured, own, newer, newerOwner, snapVal, snapSet>>

CompensateRefuse ==
  /\ phase = 2
  /\ ~Owns
  /\ restored' = FALSE
  /\ plan' = [ id |-> store.id, rev |-> store.rev, val |-> store.val ]
  /\ phase' = 3
  /\ UNCHANGED <<store, writes, cap, captured, own, newer, newerOwner, snapVal, snapSet>>

\* The replay at the end of the rollback. Claim re-reads the record and installs only while
\* it still carries the planned pair; TrustRead installs the value it already holds.
Publish ==
  /\ phase = 3
  /\ phase' = 4
  /\ IF TrustRead
       THEN snapVal' = plan.val /\ snapSet' = TRUE
       ELSE IF store.id = plan.id /\ store.rev = plan.rev
              THEN snapVal' = store.val /\ snapSet' = TRUE
              ELSE snapVal' = Nil /\ snapSet' = FALSE
  /\ UNCHANGED <<store, cap, captured, own, newer, newerOwner, plan, restored, writes>>

Next ==
  \/ Capture \/ Save \/ Publish \/ OtherWrite \/ Recreate
  \/ CompensateRestore \/ CompensateRefuse

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ store \in [ id: Ids, rev: 0..MaxWrites, val: Vals ]
  /\ cap \in RecordDomains /\ own \in RecordDomains /\ plan \in RecordDomains
  /\ newer \in [ id: Ids \cup {Nil}, rev: 0..MaxWrites ]
  /\ captured = (cap.id # Nil)
  /\ restored \in BOOLEAN /\ newerOwner \in BOOLEAN /\ snapSet \in BOOLEAN
  /\ snapVal \in Vals \cup {Nil} /\ (snapSet => snapVal # Nil)
  /\ phase \in 0..4 /\ writes \in 0..MaxWrites
  /\ restored => plan.val # Nil

\* F1: no write after this call's save means the captured record goes back, at its number.
ReplayOfCapturedRecord ==
  (phase = 4 /\ ~newerOwner) => /\ store.val = cap.val /\ store.rev = cap.rev

\* F2: a record another view stored after this call stays at the revision it stored.
NewerWriteSurvives == newerOwner => store.rev = newer.rev

\* F3: a restored record keeps the revision it was captured at, not one above it.
RestoreKeepsCapturedRevision ==
  restored /\ ~newerOwner /\ phase \in {3, 4} => store.rev = cap.rev

\* F4: the settings an overlay installs are the settings the record holds.
InstalledMatchesStore == snapSet => snapVal = store.val

====
