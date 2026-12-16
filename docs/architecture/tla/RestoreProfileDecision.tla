---- MODULE RestoreProfileDecision ----
\* Models src/core/webview/restore-provider-profile.ts resolveRestoreProfileActivation.
\* Source: HistoryItem.apiConfigName (the pin) and the currentApiConfigName global,
\* resolved against the profile list by ClineProvider.createTaskWithHistoryItemUnlocked.
\* Sink: the decision record (reactivateProfileName, refreshedApiConfigName) consumed by
\* the same method: reactivate calls activateProviderProfile, refresh rewrites the pin
\* through the repinTaskProfilePin reducer (persisted to the task file) and hands the
\* record to the Task constructor.
\* Failure: restore re-activates a stale pinned profile, so the resumed task and the
\* task header keep the old provider's context window (issue #970).
\* Invariants (first version written before the fix):
\*   FollowActive. With an existing pin and a resolvable active profile different from
\*   it, a user restore must not reactivate the pinned profile.
\*   PinNamesEffect. A refresh names exactly the active profile, and a reactivation
\*   never also refreshes.
\*   LegacyFallback. With no resolvable active profile, an existing pin is reactivated.
\* Added in the PR 2649 review ratchet (CodeRabbit round on d58eaba2c):
\*   RefreshPersists. A refresh whose pin write succeeds leaves the persisted pin
\*   naming the active profile. The caller must hand the store a record distinct from
\*   the cached one (input rule in Valid); mutating the cached record in place makes
\*   the store's delta compare drop apiConfigName, so the stale pin survives on disk
\*   (CR thread on ClineProvider.ts:1651).
\*   WriteFailureRestores. The restore reaches Task construction with the reachability
\*   it would have had if the write had succeeded: Proceed must not read the write
\*   outcome, because a failed refresh write is caught (CR thread on
\*   ClineProvider.ts:1652).
\* Added in the PR 2649 human review round (edelauna, 2026-11-30):
\*   ChildPinStable. A delegated child's restore never refreshes and reactivates only
\*   the child's own task-local pin (thread on restore-provider-profile.ts:66;
\*   delegation never changes the global profile, so the global active profile is not
\*   the user's choice for the child).
\*   RefreshNamesEffectiveActive. A refresh names the profile active at write time.
\*   The input rule switchActive = active in Valid models the provider-profile
\*   mutation queue: a user switch cannot interleave between the decision's snapshot
\*   and the write (thread on ClineProvider.ts:1620; RestoreProfileDecision.NoQueue.cfg
\*   sabotages the rule away).
\*   NoWritePreservesPin. When no write lands, the persisted record keeps its own
\*   current pin (input.savedPin), not the pin on the caller's possibly stale history
\*   copy (input.pin) - the old-history-copy ownership (threads on ClineProvider.ts
\*   :1657/1659; a full-copy write would revert newer fields). StalePin.cfg now
\*   sabotages a full-copy write.
\*   Proceed is inp.withinTimeout, no longer a constant: the queue timeout is the one
\*   modeled stopper, so restored varies across reachable states and
\*   WriteFailureRestores has content (thread on RestoreProfileDecision.tla:103;
\*   superseded in the round on 414e8fc9 - the caller catches the timeout, so
\*   Proceed is TRUE again and no modeled stopper remains).
\* Run each config on RestoreProfileDecisionMC.tla. The MC module holds the sabotage.
\* Expected: Spec.cfg passes every invariant; Sabotage.cfg fails FollowActive and
\* UserRestoreFollowsActive (the never-refresh regression is a stale-pin form);
\* CacheAlias.cfg fails RefreshPersists; WriteAbort.cfg fails WriteFailureRestores;
\* StalePin.cfg fails NoWritePreservesPin; ChildRestore.cfg fails ChildPinStable;
\* NoQueue.cfg fails RefreshNamesEffectiveActive; NoRefresh.cfg fails
\* UserRestoreFollowsActive; RawCheck.cfg fails ConfirmedAbsenceRefresh;
\* RetainSaved.cfg fails RetainSavedPolicy.
\* Result: Spec.cfg checks and holds all twelve invariants; each sabotage cfg
\* violates the invariant it names (state counts in the check log, see the commit
\* message).
\* Not modeled: the profile list (pinnedProfileExists is an oracle the caller computes),
\* the activateProviderProfile settings side effects, mode restoration, and the CLI
\* runtime skip flag (checked before the decision runs). The settings capture after the
\* activation is modeled only through the serialization rule in Valid.
\* Cost: TLC finishes in under 1 second per config.
\* Review (PR 2649, round on d58eaba2c): 1 covered (LegacyFallback - the missing-profile
\* proof case of the Regression Evidence check), 2 added (RefreshPersists + the
\* distinct-record input rule, CR thread ClineProvider.ts:1651; WriteFailureRestores,
\* CR thread ClineProvider.ts:1652), 1 gap (CR thread
\* ClineProvider.restore-follows-active-profile.spec.ts:123 - test-harness settings;
\* the model has no test doubles, the harness assertions pin it directly).
\* Review (PR 2649, round on bd9eb7d82): 1 covered (RefreshPersists +
\* WriteFailureRestores were already modeled; the defect was the passing cfg
\* checking only four of the six invariants - all six are checked now, CR thread
\* RestoreProfileDecision.cfg:6), 3 gap (mutation-diff survivors on bd9eb7d82:
\* the re-pin log text and the deleted-profile else-if guard are log/branch-level,
\* pinned by unit tests in ClineProvider.restore-follows-active-profile.spec.ts;
\* the defensive profile?.name chain is an equivalent mutant documented beside
\* the condition in ClineProvider.ts).
\* Review (PR 2649, round on 6ca11ea04): 1 gap (CR thread on
\* ClineProvider.restore-follows-active-profile.spec.ts:403 - the fall-through
\* restore must construct the task from the exact unresolved-settings snapshot;
\* expressing it would mean modeling the caller's profile.apiProvider activation
\* guard, which sits outside the decision record like the activation side
\* effects above; pinned by the strengthened exact-config unit assertion).
\* Review (PR 2649, round on ea2d69b75): 1 added (NoWritePreservesPin + the sink
\* fallback it pins: the no-write path now persists the selected input's pin,
\* factored as PersistedPin so StalePin.cfg sabotages the stale form; CR thread
\* RestoreProfileDecision.tla:109), 0 covered, 0 gap.
\* Review (PR 2649, human round 1, edelauna 2026-11-30): 3 added (ChildPinStable +
\* the origin input, thread restore-provider-profile.ts:66; RefreshNamesEffectiveActive
\* + the switchActive input and the queue rule in Valid, thread ClineProvider.ts:1620;
\* the savedPin input making NoWritePreservesPin pin the persisted record's own pin
\* instead of the caller's copy, threads ClineProvider.ts:1657/1659), 1 changed
\* (Proceed is inp.withinTimeout instead of TRUE so WriteFailureRestores is a real
\* constraint; WriteAbort.cfg still fails it, thread RestoreProfileDecision.tla:103),
\* 1 covered (FollowActive and LegacyFallback were already the stale-pin and
\* missing-profile behavior the round's other threads restate).
\* Review (PR 2649, CodeRabbit round on 414e8fc9, 2026-12-04): 2 added
\* (UserRestoreFollowsActive - a user restore must refresh the pin to the active
\* profile even when a resolver regression returns the original record unchanged,
\* thread check-task-lifecycle.ts:375; ConfirmedAbsenceRefresh + the rawCheck input
\* rule in Valid - a refresh of a pin missing from the validated list lands only
\* when the raw settings file confirms absence, because listConfig drops
\* validation-failed entries and a failed raw read must not look like confirmed
\* absence, thread ProviderSettingsManager.ts:434), 1 changed (Proceed is TRUE: the
\* caller catches the queue timeout in the restore error handler, aborts the
\* callback and continues with a fresh snapshot, so no modeled stopper remains;
\* thread ClineProvider.ts:1627), 1 gap (the abort-and-bounded-settle-before-
\* continue rule needs a concurrent-callback process the model does not have;
\* pinned by the delayed-activation, bounded-settle-wait and pending-switch tests
\* in ClineProvider.restore-follows-active-profile.spec.ts), 0 covered.
\* Review (PR 2649, CodeRabbit round on b5d9729c7, 2026-12-09): 3 added (the
\* retain-saved policy + input, thread ClineProvider.ts:1679; the raw-presence
\* gate moved into the PersistedPin sink, thread RestoreProfileDecision.tla:162;
\* RefreshPersists scoped to permitted writes), 1 changed (FollowActive and
\* UserRestoreFollowsActive scoped to the follow-active policy), 0 gap. RawCheck.cfg
\* sabotages the sink gate, RetainSaved.cfg the policy (DecideIgnoresPolicy).

CONSTANT NoActive   \* sentinel: no resolvable active profile at restore time

VARIABLES input, decision, storedPin, restored

vars == <<input, decision, storedPin, restored>>

NoProfile == "absent"   \* decision marker: reactivate nothing
Keep == "keep"          \* decision marker: preserve the stored pin

Input ==
    [pin: {"p1", "p2", "absent"}, active: {"p1", "p2", NoActive},
     pinExists: BOOLEAN, pinWriteOk: BOOLEAN, distinctRecord: BOOLEAN,
     origin: {"user", "child"}, savedPin: {"p1", "p2", "absent"},
     switchActive: {"p1", "p2", NoActive},
     rawCheck: {"present", "absent", "unknown"},
     policy: {"follow-active", "retain-saved"}]

\* Mirrors resolveRestoreProfileActivation rule for rule: a delegated child's own
\* pin is authoritative and never refreshed, and retain-saved re-activates it.
Decide(inp) ==
    IF inp.pin = "absent" THEN [r |-> NoProfile, f |-> Keep]
    ELSE IF inp.policy = "retain-saved" THEN
        IF inp.pinExists THEN [r |-> inp.pin, f |-> Keep]
        ELSE [r |-> NoProfile, f |-> Keep]
    ELSE IF inp.origin = "child" THEN
        IF inp.pinExists THEN [r |-> inp.pin, f |-> Keep]
        ELSE [r |-> NoProfile, f |-> Keep]
    ELSE IF ~inp.pinExists THEN
        IF inp.active # NoActive THEN [r |-> NoProfile, f |-> inp.active]
        ELSE [r |-> NoProfile, f |-> Keep]
    ELSE IF inp.active = NoActive THEN [r |-> inp.pin, f |-> Keep]
    ELSE IF inp.active = inp.pin THEN [r |-> inp.pin, f |-> Keep]
    ELSE [r |-> NoProfile, f |-> inp.active]

\* A refresh-shaped input is one whose decision carries a new pin.
Refreshes(inp) == Decide(inp).f # Keep

\* The sink: the pin persisted after one restore. Only a permitted refresh write
\* (raw presence confirms the pin is gone) patches the store's current record; every
\* other path keeps the store's own pin, never the caller's stale copy.
PersistedPin(dec, inp, prev) ==
    IF dec.f # Keep /\ inp.pinWriteOk /\ inp.distinctRecord
          /\ (inp.pinExists \/ inp.rawCheck = "absent") THEN dec.f ELSE inp.savedPin

\* Caller rules: no existing flag for an absent pin, the write carries a fresh copy,
\* and the queue serializes the restore (no interleaved switch). The raw-presence
\* gate lives in PersistedPin, not here (PR 2649 CR, RestoreProfileDecision.tla:162).
Valid(inp) ==
    /\ ((inp.pin = "absent") => (~inp.pinExists))
    /\ (Refreshes(inp) => inp.distinctRecord)
    /\ inp.switchActive = inp.active

\* The caller catches the queue timeout, aborts the callback and continues with a
\* fresh snapshot; no modeled stopper remains (PR 2649 CR, ClineProvider.ts:1627).
Proceed(dec, inp) == TRUE

Init ==
    /\ input = [pin |-> "absent", active |-> NoActive, pinExists |-> FALSE,
                pinWriteOk |-> TRUE, distinctRecord |-> TRUE,
                origin |-> "user", savedPin |-> "absent",
                switchActive |-> NoActive, rawCheck |-> "absent",
                policy |-> "follow-active"]
    /\ decision = Decide(input)
    /\ storedPin = input.savedPin
    /\ restored = Proceed(Decide(input), input)

Next ==
    \E inp \in Input :
        /\ Valid(inp)
        /\ input' = inp
        /\ decision' = Decide(inp)
           \* An aliased write (the cached record handed back to the store) makes the
           \* delta compare omit apiConfigName, so the stale pin survives on disk.
        /\ storedPin' = PersistedPin(decision', inp, storedPin)
        /\ restored' = Proceed(decision', inp)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ decision.r \in {"p1", "p2", "absent"}
    /\ decision.f \in {"p1", "p2", "keep"}
    /\ storedPin \in {"p1", "p2", "absent"}
    /\ restored \in BOOLEAN
    /\ input.policy \in {"follow-active", "retain-saved"}

FollowActive ==
    (input.pin # "absent" /\ input.origin = "user" /\ input.policy = "follow-active"
        /\ input.pinExists
        /\ input.active # NoActive /\ input.active # input.pin) => decision.r = NoProfile

PinNamesEffect ==
    /\ (decision.f # Keep) => decision.f = input.active
    /\ (decision.r # NoProfile) => decision.f = Keep

LegacyFallback ==
    (input.pin # "absent" /\ input.origin = "user" /\ input.pinExists
        /\ input.active = NoActive) => decision.r = input.pin

\* A permitted refresh write leaves the persisted pin naming the active profile; a
\* suppressed write keeps the saved one (ConfirmedAbsenceRefresh pins that branch).
RefreshPersists ==
    (decision.f # Keep /\ input.pinWriteOk
        /\ (input.pinExists \/ input.rawCheck = "absent")) => storedPin = decision.f

\* No write landed: the persisted record keeps its own pin - a stale caller copy
\* cannot overwrite a newer one.
NoWritePreservesPin ==
    (~(decision.f # Keep /\ input.pinWriteOk /\ input.distinctRecord)) => storedPin = input.savedPin

\* A delegated child is never refreshed to the global profile and reactivates only
\* its own task-local pin.
ChildPinStable ==
    (input.origin = "child") =>
        /\ decision.f = Keep
        /\ (decision.r # NoProfile) => decision.r = input.pin

\* The queue serialized the restore, so a refresh names the profile active at write
\* time - the same profile the decision snapshotted.
RefreshNamesEffectiveActive ==
    (decision.f # Keep) => decision.f = input.switchActive

\* The automatic reopen policy keeps the task's own saved pin (the delegated child
\* re-activated its task-local profile there, thread ClineProvider.ts:1679); when
\* the pin exists, reactivation is REQUIRED (CR round on 9faa6cbc1, TLA:270).
RetainSavedPolicy ==
    (input.pin # "absent" /\ input.pinExists /\ input.policy = "retain-saved") =>
        /\ decision.r = input.pin
        /\ decision.f = Keep

\* A user restore follows the active profile: a resolvable, differing active must
\* refresh (CR thread on check-task-lifecycle.ts:375). Scoped to follow-active; the
\* equal-pin and no-active cases are LegacyFallback's.
UserRestoreFollowsActive ==
    (input.pin # "absent" /\ input.origin = "user" /\ input.policy = "follow-active"
        /\ input.active # NoActive /\ input.active # input.pin) => decision.f = input.active

\* A refresh of a list-missing pin lands only on confirmed raw absence; a
\* validation-failed entry or failed read keeps the saved pin (PSM.ts:434).
ConfirmedAbsenceRefresh ==
    (decision.f # Keep /\ ~input.pinExists /\ input.rawCheck # "absent") =>
        storedPin = input.savedPin

\* The restore reaches Task construction with the reachability it would have had if
\* the refresh write had succeeded: Proceed must not read the write outcome.
WriteFailureRestores ==
    restored = Proceed(decision, [input EXCEPT !.pinWriteOk = TRUE])

====
