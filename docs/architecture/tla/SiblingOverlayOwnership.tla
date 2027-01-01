---- MODULE SiblingOverlayOwnership ----
\* Models the sibling overlay install in src/core/webview/ClineProvider.ts.
\* Source: one view snapshots the record a pinned sibling falls back on - its id, its

\* write revision and its settings - before a shared provider write, then queues the
\* install on that sibling's own mutation queue. Sink: the sibling's view-local overlay.

\* Competing actors inside the window: the sibling re-pinning, another view writing an
\* overlay into that sibling, another host saving the same record through a queue this

\* view cannot see, the caller's own removal of the record, and another view deleting
\* it. Failures this change must prevent, one sentence each:

\* F1 An install carries settings read before a newer save, so the sibling shows values
\*    the record no longer holds.

\* F2 An install lands after the sibling pinned another profile.
\* F3 An install paves settings another view wrote into that sibling with this snapshot.

\* F4 An install certifies itself against a pair a competing change already moved, which
\*    includes a re-save of identical settings that a value test cannot see.

\* F5 The install and another write to that view run inside it at the same time.
\* Invariants, each the opposite of one failure: InstalledMatchesStore (F1),

\* InstalledMatchesPin (F2), InstalledBeatsOwn (F3), NoPaveOverNewerSave (F4),
\* QueueMutualExclusion (F5). TypeOK is the state rule. Source and sink functions:

\* snapshotSiblingOverlaysBeforeSharedSettingsWrite, enqueueProviderProfileMutation,
\* readProfileRecordState, _saveViewLocalStateFromMutation.

\* Mode is the target rule: the commit joins the queue, re-reads the record, and
\* installs only while the pair, the pin, and the absence of an overlay in that view all

\* still hold. A record that is gone is accepted only for the caller that removes it.
\* Sabotage constants: TrustVerify installs without re-reading; ValueVerify compares

\* values instead of the pair; NoPinCheck and NoOwnCheck drop one commit-time re-check;
\* NoQueue skips the queue; AbsentAlways accepts a missing record for every caller.

\* Deleting says whether the calling operation is the one that removes the record.
\* Expected before the run: Mode passes with Deleting FALSE. TrustVerify breaks

\* InstalledMatchesStore and NoPaveOverNewerSave. ValueVerify breaks
\* NoPaveOverNewerSave only. NoPinCheck breaks InstalledMatchesPin. NoOwnCheck breaks

\* InstalledBeatsOwn. NoQueue breaks QueueMutualExclusion. AbsentAlways breaks
\* InstalledMatchesStore. With Deleting TRUE the Mode rule is expected to break

\* NoPaveOverNewerSave: a competing save and then the caller's own delete leave a
\* record this view declares absent, and it installs the older settings anyway.

\* Actual findings: the base run passes with 181 distinct states at search depth 9. Each
\* probe goes red on exactly one invariant, and the invariant names differ per config, so

\* no probe is a duplicate of another: TrustVerify breaks InstalledMatchesStore (48 states,
\* depth 5); ValueVerify breaks NoPaveOverNewerSave (52, depth 5) and nothing shallower;

\* NoPinCheck breaks InstalledMatchesPin (114, depth 6); NoOwnCheck breaks
\* InstalledBeatsOwn (115, depth 6); NoQueue breaks QueueMutualExclusion (31, depth 4);

\* AbsentAlways breaks InstalledOverAbsentOnlyWhenDeclared (69, depth 5). The expectation
\* above named InstalledMatchesStore for AbsentAlways: the same trace, reported against

\* that invariant until F1 gave way to the declared-absence rule, which names the case
\* precisely. The deleting case was measured from a config kept outside this directory so

\* the gate keeps one pass and six fails: Mode with Deleting TRUE reaches 69 states and
\* breaks NoPaveOverNewerSave, as expected - once the caller's own delete makes the

\* record absent, it installs a snapshot taken before a competing change. No
\* counterexample was dropped as a false alarm, and no invariant came back null.

\* Cost: the seven in-directory runs take 8 seconds of wall clock for the whole gate
\* (TLC 2.19, one worker, WSL); each single run takes about 3 seconds including startup.

\* State counts: 181, 48, 52, 114, 115, 31 and 69 distinct states, plus 69 for the
\* deleting run. Agent time is not measured: three parse fixes and one model fix came

\* first, and the model fix is itself a finding - the first version let a second snapshot
\* start inside the first install, which TypeOK caught as done holding pending.

\* Review: PR 1565 thread 4648093359, which asks this cell to verify the pair before a
\* save or a restore. Findings: 2 covered (the pair check at commit time is F1 and F4;

\* the commit-time pin and overlay re-checks the parent code already ran are F2 and F3),
\* 1 added (F5, the view-local mutation queue, which ProfileRecordRevision.tla recorded

\* as its gap), 1 gap (accepted absence is a constant here, so the deleting case is
\* measured but not gateable, and the self branch that commits without re-entering this

\* view's own queue is not modeled).
\* Property test: the vitest rows named in the commit body are the tests for F1 to F5.

\* Configs: SiblingOverlayOwnership.cfg must pass. Must fail: .InstallsWithoutReReading,
\* .CertifiesValuesNotPair, .IgnoresThePinRecheck, .PavesTheSiblingOwnOverlay,

\* .CommitsWithoutJoiningTheQueue, .AcceptsAbsentRecordAlways, .RestoreLowersRev.
\* RestoreLowersRev sets RestoreBumps to FALSE and fails InstalledMatchesStore (235 states).
\* Not modeled: a second profile name, the shared selection, secret storage, the webview,

\* and any write that lands after the install (the next refresh sees that value).

\* MC: the base cfg drops the mode assignments; each variant maps Mode through
\* SiblingOverlayOwnershipMC. The body holds the defaults.

\* Implementation revision: vps2/f6-e2e-viewstate at c88de490d9; checks pending.
\* Ratchet (PR 2959, thread 5015448853): 1 added (the marker), 0 covered, 0 gap.

EXTENDS Naturals

Mode == "Queue"
Deleting == FALSE
RestoreBumps == TRUE

RecordIds == { "p", "q" }
Vals == { "c", "n", "o" }
OwnSettings == "s"
Nil == "none"
DefaultRev == 0
MaxWrites == 2
RecordDomains == [ id: RecordIds \cup {Nil}, rev: 0..MaxWrites, val: Vals \cup {Nil} ]
PinNames == { "P", "Q" }
Installs == Vals \cup {Nil}
OwnOverlays == Vals \cup {OwnSettings, Nil}

VARIABLES store, pin, own, inst, cap, newerWrites, insideA, insideS, pending, done, writes, installedOverAbsent

vars == <<store, pin, own, inst, cap, newerWrites, insideA, insideS, pending, done, writes, installedOverAbsent>>

\* Init holds a record the sibling's pin falls back on, and a sibling with no overlay of
\* its own: exactly the state the snapshot filter keeps.
Init ==
  /\ store = [ id |-> "p", rev |-> DefaultRev, val |-> "c" ]
  /\ pin = "P"
  /\ own = Nil
  /\ inst = Nil
  /\ cap = [ id |-> Nil, rev |-> DefaultRev, val |-> Nil ]
  /\ newerWrites = 0
  /\ insideA = FALSE /\ insideS = FALSE
  /\ pending = FALSE /\ done = FALSE
  /\ writes = 0
  /\ installedOverAbsent = FALSE

\* readProfileRecordState: the activating view captures the pair and the settings under
\* which the sibling is falling back. One install per sibling: the real filter excludes a

\* view that already holds an overlay, so the model does not queue a second one.
Snapshot ==
  /\ pending = FALSE /\ done = FALSE /\ insideA = FALSE
  /\ pin = "P" /\ own = Nil
  /\ store.id # Nil
  /\ pending' = TRUE
  /\ cap' = store
  /\ UNCHANGED <<store, pin, own, inst, newerWrites, insideA, insideS, done, writes, installedOverAbsent>>

\* Before the snapshot, when RestoreBumps is FALSE, a save moves the record to revision 1
\* so a later Restore can lower it back to 0 and a subsequent save can reuse revision 1.
PreSnapshotSave ==
  /\ ~RestoreBumps /\ ~pending /\ ~done /\ ~insideA /\ store.id # Nil /\ store.rev = 0
  /\ store' = [ id |-> store.id, rev |-> store.rev + 1, val |-> "n" ]
  /\ UNCHANGED <<pin, own, inst, cap, newerWrites, insideA, insideS, pending, done, writes, installedOverAbsent>>

\* A rollback restores an earlier record value. Matching CompensateRestore with
\* RestoreBumps = FALSE, it lowers store.rev so a later save can reuse a captured pair.
Restore ==
  /\ pending /\ ~done /\ writes < MaxWrites /\ store.id # Nil
  /\ (RestoreBumps \/ store.rev > 0)
  /\ writes' = writes + 1
  /\ newerWrites' = newerWrites + 1
  /\ store' = [ id |-> store.id,
                rev |-> IF RestoreBumps THEN store.rev + 1 ELSE store.rev - 1,
                val |-> "c" ]
  /\ UNCHANGED <<pin, own, inst, cap, insideA, insideS, pending, done, installedOverAbsent>>

\* Another host saves the same name through its own manager: the revision moves and this
\* view's queue cannot see it. The value may repeat what the record already held.
ExternalSave ==
  /\ pending /\ ~done /\ writes < MaxWrites /\ store.id # Nil
  /\ writes' = writes + 1
  /\ newerWrites' = newerWrites + 1
  /\ \E v \in Vals : store' = [ id |-> store.id, rev |-> store.rev + 1, val |-> v ]
  /\ UNCHANGED <<pin, own, inst, cap, insideA, insideS, pending, done, installedOverAbsent>>

\* Another view deletes the record. It is a competing removal, so it moves the counter
\* F4 reads, and the target rule installs nothing over it.
OtherDeletes ==
  /\ pending /\ ~done /\ writes < MaxWrites /\ store.id # Nil
  /\ writes' = writes + 1
  /\ newerWrites' = newerWrites + 1
  /\ store' = [ id |-> Nil, rev |-> store.rev + 1, val |-> Nil ]
  /\ UNCHANGED <<pin, own, inst, cap, insideA, insideS, pending, done, installedOverAbsent>>

\* Some view recreates the name: the same pin now names a different record.
Recreate ==
  /\ pending /\ ~done /\ writes < MaxWrites /\ store.id = Nil
  /\ writes' = writes + 1
  /\ newerWrites' = newerWrites + 1
  /\ \E v \in Vals : store' = [ id |-> "q", rev |-> store.rev + 1, val |-> v ]
  /\ UNCHANGED <<pin, own, inst, cap, insideA, insideS, pending, done, installedOverAbsent>>

\* The caller's own operation removes the record it snapshotted. Its removal is declared
\* up front, so it is not counted as a competing change.
RecordGone ==
  /\ Deleting /\ pending /\ ~done /\ writes < MaxWrites /\ store.id # Nil
  /\ writes' = writes + 1
  /\ store' = [ id |-> Nil, rev |-> store.rev + 1, val |-> Nil ]
  /\ UNCHANGED <<pin, own, inst, cap, newerWrites, insideA, insideS, pending, done, installedOverAbsent>>

\* The sibling re-pins to another profile through its own queue, still with no overlay of
\* its own: the durable pin leg a deletion or a settings write takes.
SiblingRepin ==
  /\ pending /\ ~done /\ pin = "P"
  /\ (Mode = "NoQueue" \/ ~insideA)
  /\ insideS' = TRUE
  /\ pin' = "Q"
  /\ UNCHANGED <<store, own, inst, cap, newerWrites, insideA, pending, done, writes, installedOverAbsent>>

\* Another view's refresh installs an overlay into this sibling while its pin stays: the
\* view now reports settings this snapshot never saw.
SiblingOverlay ==
  /\ pending /\ ~done /\ own = Nil
  /\ (Mode = "NoQueue" \/ ~insideA)
  /\ insideS' = TRUE
  /\ own' = OwnSettings
  /\ UNCHANGED <<store, pin, inst, cap, newerWrites, insideA, pending, done, writes, installedOverAbsent>>

SiblingRelease ==
  /\ insideS
  /\ insideS' = FALSE
  /\ UNCHANGED <<store, pin, own, inst, cap, newerWrites, insideA, pending, done, writes, installedOverAbsent>>

\* The record still carries the captured pair. A record that is gone is accepted only for
\* the caller that removes it; AbsentAlways accepts it for every caller.
RecordPresent == store.id # Nil
AcceptsAbsent == ~RecordPresent /\ (Deleting \/ Mode = "AbsentAlways")
PairMatches == RecordPresent /\ store.id = cap.id /\ store.rev = cap.rev
Certified ==
  CASE Mode = "TrustVerify" -> TRUE
    [] Mode = "ValueVerify" -> RecordPresent /\ store.val = cap.val
    [] OTHER           -> PairMatches \/ AcceptsAbsent
PinStillPinned == Mode = "NoPinCheck" \/ pin = "P"
NoOwnOverlay == Mode = "NoOwnCheck" \/ own = Nil
WillCommit ==
  /\ pending /\ ~done
  /\ (Mode = "NoQueue" \/ ~insideS)
  /\ PinStillPinned /\ NoOwnOverlay /\ Certified

\* The queued commit. It installs the settings it captured; they coincide with the
\* re-read value because every save that changes a value also moves the revision.
ACommit ==
  /\ WillCommit
  /\ insideA' = TRUE
  /\ pending' = FALSE
  /\ inst' = cap.val
  /\ installedOverAbsent' = ~RecordPresent
  /\ UNCHANGED <<store, pin, own, cap, newerWrites, insideS, done, writes>>

\* The same commit finding a record it may not certify: the view keeps what it holds.
ASkip ==
  /\ pending /\ ~done /\ (Mode = "NoQueue" \/ ~insideS) /\ ~WillCommit
  /\ insideA' = TRUE
  /\ pending' = FALSE
  /\ UNCHANGED <<store, pin, own, inst, cap, newerWrites, insideS, done, writes, installedOverAbsent>>

\* Leaving that view's mutation section ends the install.
ARelease ==
  /\ insideA
  /\ insideA' = FALSE
  /\ done' = TRUE
  /\ UNCHANGED <<store, pin, own, inst, cap, newerWrites, insideS, pending, writes, installedOverAbsent>>

Next ==
  \/ PreSnapshotSave
  \/ Snapshot
  \/ ExternalSave
  \/ Restore
  \/ OtherDeletes
  \/ Recreate
  \/ RecordGone
  \/ SiblingRepin
  \/ SiblingOverlay
  \/ SiblingRelease
  \/ ACommit
  \/ ASkip
  \/ ARelease

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ store \in [ id: RecordIds \cup {Nil}, rev: 0..MaxWrites, val: Vals \cup {Nil} ]
  /\ (store.id = Nil <=> store.val = Nil)
  /\ cap \in RecordDomains
  /\ pin \in PinNames /\ own \in OwnOverlays /\ inst \in Installs
  /\ newerWrites \in 0..MaxWrites /\ writes \in 0..MaxWrites
  /\ insideA \in BOOLEAN /\ insideS \in BOOLEAN
  /\ pending \in BOOLEAN /\ done \in BOOLEAN
  /\ done => /\ ~pending /\ ~insideA /\ ~insideS

\* F1: what the overlay shows is what the pinned record holds.
InstalledMatchesStore ==
  done /\ inst # Nil /\ ~installedOverAbsent => RecordPresent /\ store.val = inst

\* The one case the target rule accepts without a record: the caller that removes it. An
\* install over an absent record for any other caller paves a name this view holds nothing about.
InstalledOverAbsentOnlyWhenDeclared ==
  done /\ installedOverAbsent => Deleting

\* F2: the install lands only while the sibling still pins the snapshotted name.
InstalledMatchesPin == done /\ inst # Nil => pin = "P"

\* F3: settings another view put into that sibling are not paved by this snapshot.
InstalledBeatsOwn == done /\ inst # Nil => own = Nil

\* F4: no competing change lands between the capture and the install it certifies.
NoPaveOverNewerSave == done /\ inst # Nil => newerWrites = 0

\* F5: the install and another write to that view are never inside it together.
QueueMutualExclusion == ~(insideA /\ insideS)

====
