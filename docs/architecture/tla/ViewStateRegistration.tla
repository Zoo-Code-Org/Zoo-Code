---- MODULE ViewStateRegistration ----
\* Models the view-state registration in src/core/webview/ClineProvider.ts.
\* Source: a launch message names a stable view id, setViewStateId registers it, and
\* registerAndLoadViewState starts the persisted read through loadViewState. Sink: an
\* API task created in src/extension/api.ts once viewStateReadiness settles. A read and
\* a registration are one step here: the re-key and the profile lookup collapse into it.
\* Failures this change must prevent, one sentence each:
\* F1 A relaunch that names the id under registration settles readiness while that read
\*    is still open, so the task starts on shared defaults, not on this view's persisted
\*    mode and profile.
\* F2 A relaunch that names no usable id settles readiness while a read is open.
\* F3 A relaunch starts its own persisted read, so two reads for one id run at once.
\* F4 A launch that names a different id is swallowed by a join, so the view never
\*    registers the id the newest launch named.
\* F5 A launch with no usable id and nothing in flight leaves readiness unsettled, so
\*    API task creation falls through to its timeout.
\* F6 A registration whose read fails after a newer registration named its own id
\*    rolls that newer id back to the temporary name, so the next save persists
\*    under a key the view no longer uses.
\* F7 A mutation that completes while the re-resolve lookup is in flight is lost: the
\*    load's final assignment replaces the live pin with the mode the read held, even
\*    though the durable store holds the newer one, and the pin the last save chose is
\*    reverted to the name the settings were resolved for.
\* F8 Settings resolved for a pin the buffer no longer holds are paired with it, so the
\*    view shows one profile's credentials under another profile's name.
\* Invariants, each the opposite of one failure: TaskSeesLoadedState (F1, F2),
\* OneReadPerRegistration (F3), NewestLaunchOwnsView (F4), IdleFallbackSettles (F5).
\* NewerRegistrationKeepsId (F6) is the harm this round's thread names.
\* Round-3 invariants: SavedModeSurvives and NewestPinChoiceSurvives (F7),
\* SettingsPairedWithCurrentPin (F8).
\* TypeOK is the state rule.
\* Mode is the shipped rule. A launch that names the id under registration, or names no
\* usable id at all, joins the read in flight and settles nothing. A launch that names
\* another id registers it and starts its own read, even while an older read is open.
\* Sabotage constants: TrustRepeat settles readiness on a joining launch, which is what
\* the parent code did. ReloadOnRepeat starts a second read for a joining launch.
\* JoinEveryLaunch also joins a launch that names another id, which drops that id.
\* NoFallbackResolve leaves readiness unsettled for a launch that registers nothing.
\* RollbackWithoutToken drops the registration token: a failed older read rolls the
\* id back even when a newer registration owns it, which is what the parent code did.
\* SecondPass is the shipped rule for the re-resolve window: On reconciles the buffer
\* again and pairs settings with the pin the buffer holds. NoSecondPass drops that
\* reconciliation, which is what the parent code did. NoDiscard keeps settings resolved
\* for the older name paired with the newer pin.
\* Expected before the run: Mode passes. TrustRepeat breaks TaskSeesLoadedState and
\* nothing else, because a released task shows the shared mode while its own read is
\* open. ReloadOnRepeat breaks OneReadPerRegistration only, because readiness still
\* settles after the first read and no id is dropped. JoinEveryLaunch breaks
\* NewestLaunchOwnsView only, and NoFallbackResolve breaks IdleFallbackSettles only.
\* No probe is expected to break TypeOK. A join is not expected to deadlock, because
\* every read ends in one of the two read actions, which settle readiness.
\* Actual after the run: Mode passed on 67 distinct states at depth 7. Each sabotage
\* config failed on its own invariant and on no other: RepeatsSettleEarly broke
\* TaskSeesLoadedState (43 states, depth 5), RepeatStartsSecondRead broke
\* OneReadPerRegistration (7 states, depth 3), JoinsANewerId broke NewestLaunchOwnsView
\* (16 states, depth 4), and FallbackNeverSettles broke IdleFallbackSettles (4 states,
\* depth 2). No probe broke TypeOK, which is what the expectation said. The shortest
\* counterexample for RepeatsSettleEarly is five states: register id a; a relaunch that
\* names a settles readiness while the read for a is still open; the API call arrives;
\* it is released on shared state with loaded false. The vitest row that registers the
\* same view id again mid-load fails on the parent code for the same reason, so this
\* counterexample replays in code. Null results: no probe found a join that cannot be
\* resumed, so the expected absence of a deadlock holds here, and no invariant that
\* should have failed came back null.
\* Cost: the five in-directory runs take 5 seconds of wall clock for the whole gate (TLC
\* 2.19, one worker, WSL java); each single run takes about one second after startup.
\* Two model fixes came before the pass, and each is itself a finding: the mode arms were
\* first written as guarded conjunctions, which switched the joining launch off in the
\* shipped mode, and both counters needed bounds before TypeOK stopped firing on runs
\* that registered a third time.
\* Review: PR 1565 thread 4648093246, which asks a repeat registration of the same view
\* id to wait for the running hydration, and keeps the immediate fallback for a launch
\* with no usable id and nothing pending. Findings: 0 covered (no spec in this folder
\* modeled view-state registration before this one), 4 added (TaskSeesLoadedState for F1
\* and F2, which is the harm the thread names; IdleFallbackSettles for the fallback the
\* thread asks to keep; and OneReadPerRegistration and NewestLaunchOwnsView, which hold
\* the fix to the two edges the thread does not ask to change), 3 gaps. Gap 1: readiness
\* is a one-shot promise, so the model registers only while it is unsettled and never
\* models a retry registration that follows a settled one; the vitest retry row covers
\* that path in code. Gap 2: the ownership check for an id another live view holds, and
\* the oversized and non-string arms, all keep the immediate resolve, and are not
\* modeled. Gap 3: dispose and the bounded API timer appear as declared outcomes
\* (ReadFailed and ApiTimedOut), not as timers or as a second actor.
\* SiblingOverlayOwnership.tla still carries its own 1 gap - the accepted absence that is
\* measured but not gateable, and the self branch that commits without re-entering this
\* view's own queue. This cell did not close it.
\* Review round 2: PR 1565 thread 4648093251, "Do not roll back a newer view
\* registration". Both rollback paths in registerAndLoadViewState restore the previous
\* id unconditionally, so a registration whose read fails after a newer one named its
\* own id takes that id back: the view then holds the temporary key while its buffer
\* carries the newer registration's selections, and the next save persists under the
\* temporary key. The fix names the registration with a token and restores the
\* previous id only while the failing registration still owns it.
\* Expected before this run: Mode passes with NewerRegistrationKeepsId added.
\* RollbackWithoutToken breaks NewerRegistrationKeepsId and NewestLaunchOwnsView and
\* no other invariant: the buffer keeps the newer registration's loaded state while
\* the id points at the temporary key, and the id its newest launch named is gone.
\* No probe is expected to break TypeOK, and no probe is expected to deadlock, because
\* the stale read ends in StaleReadFailed and settles nothing new.
\* Actual after this run: NOT RUN on this lane - no JVM (where java exits 1); the lead
\* sweeps the six configs. Expected-before stands as written above, stated before
\* the run.
\* Findings for this round: 0 covered by an earlier spec in this folder for this
\* failure, 1 added (NewerRegistrationKeepsId), 1 gap. Gap 4: readiness is a one-shot
\* resolve shared by every registration, so an older registration's finally can
\* settle readiness while a newer read is still open; the model keeps readiness owned
\* by the newest read, so StaleReadFailed settles nothing and that interleaving is
\* not modeled.
\* Property test for this round: the vitest rows "keeps the id a newer registration
\* owns when an older registration's read fails" and "... when an older registration's
\* re-key write fails" in ClineProvider.spec.ts test F6 on both rollback paths.
\* Review round 3: PR 1565 thread 4648093254, "Keep mutations that finish during the
\* second profile lookup". loadViewState reconciles the buffer fields that changed while
\* its first profile lookup was in flight, then re-resolves settings for a pin that moved
\* inside that window. The re-resolve is a second await, and the reconciliation does not
\* run again after it, so a field saved during the second await is lost and settings
\* resolved for the older pin get paired with the newer one. A reset-generation check
\* cannot see a field mutation, so only a second pass can.
\* Expected before this run: Mode passes with the three round-3 invariants added.
\* NoSecondPass breaks SavedModeSurvives and NewestPinChoiceSurvives and nothing else:
\* the buffer keeps the mode the read held and the pin reverts to the name the settings
\* were resolved for. NoDiscard breaks SettingsPairedWithCurrentPin and nothing else.
\* No probe is expected to break TypeOK, and no probe is expected to deadlock, because
\* every re-resolve ends in SecondLookupSettles.
\* Actual after this run: measured by the cell author from WSL (OpenJDK 21.0.13,
\* tla2tools 2.19, tlc2.TLC -workers auto, spec and configs staged under /tmp so TLC's
\* states directory never lands in the lane; the lane itself has no JVM). The base
\* config passes: "Model checking completed. No error has been found." over 8467 states
\* generated, 2257 distinct states, depth 13. NoSecondPass breaks SavedModeSurvives and
\* NewestPinChoiceSurvives and nothing else - each confirmed with a one-invariant probe,
\* and its SettingsPairedWithCurrentPin probe passes. NoDiscard breaks
\* SettingsPairedWithCurrentPin and nothing else - its SavedModeSurvives and
\* NewestPinChoiceSurvives probes pass. No probe breaks TypeOK and none deadlocks. The
\* five earlier configs break the invariant their arm names: IdleFallbackSettles
\* (NoFallbackResolve), NewestLaunchOwnsView (JoinEveryLaunch), OneReadPerRegistration
\* (ReloadOnRepeat), TaskSeesLoadedState (TrustRepeat) and NewestLaunchOwnsView
\* (RollbackWithoutToken). The round-2 receipt recorded counts, not names, so these are
\* the names measured now. State counts move run to run under -workers auto and TLC
\* prints its fingerprint estimate per run, so quote verdicts, not counts.
\* One refinement the first run forced: the pairing invariant fired on the transient
\* mismatch that exists while the re-resolve is in flight, so it is guarded on
\* secondLookup = FALSE - the harm it names is the pairing the load installs.
\* Findings for this round: 0 covered by an earlier spec in this folder for this
\* failure, 3 added (SavedModeSurvives, NewestPinChoiceSurvives,
\* SettingsPairedWithCurrentPin), 3 gaps. Gap 5: the re-resolve is modelled inside one
\* read window; ReadDone, ReadFailed and StaleReadFailed do not re-derive the pin
\* dimension, so a read that fails or an older read ending during a re-resolve is not a
\* distinct interleaving, and a read that ends while one is pending leaves secondLookup
\* set, which freezes the dimension instead of forcing the settle. Gap 6: one pin move
\* per load starts the re-resolve and one more move during it is the deepest move
\* representable. Gap 7: the durable store is not modelled separately; the vitest row
\* asserts both halves of F7 - the buffer and the stored map - because the harm is them
\* disagreeing after a save already persisted.
\* Cost: the eight-config sweep takes about 30 seconds of wall clock including JVM
\* startup (TLC 2.19, -workers auto, WSL java); the base config's search itself
\* finishes in under one second after startup.
\* Property test for this round: the vitest rows "keeps a mode saved during the
\* re-resolve lookup instead of the mode the load read" and "discards the settings the
\* re-resolve lookup resolved when the pin moves again during it" in
\* ClineProvider.spec.ts test F7 and F8 inside one load.

\* Configs: ViewStateRegistration.cfg must pass. Must fail: .RepeatsSettleEarly,
\* .RepeatStartsSecondRead, .JoinsANewerId, .FallbackNeverSettles, .StaleFailureRollsBack,
\* .NoSecondPass, .NoDiscard. Every config sets SecondPass: "On" except the last two.
\* Property test: the vitest rows "keeps viewStateReadiness pending when the same view
\* id is registered again mid-load" and "keeps viewStateReadiness pending when a blank
\* view id arrives mid-registration" in ClineProvider.spec.ts test F1, F2 and F5.
\* The round-2 rows named in the review block above test F6.
\* The round-3 rows named in the review block above test F7 and F8.
\* Not modeled: a second view that holds an id, the webview that sends the launch
\* message, the re-key of the durable entry, the profile lookup inside the read, the
\* fields a user changes while the read runs, and dispose.
EXTENDS Naturals

\* None stands for an id that no read covers.
None == "none"

CONSTANT Mode
CONSTANT SecondPass

\* Two view ids are enough: one to register, and one to supersede it.
Ids == { "a", "b" }

\* Two launches are enough: one read that runs, and one message that arrives
\* while it runs.
MaxLaunches == 2

VARIABLES id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond

vars == <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

Names == Ids \cup {"temp"}

\* The pin domain is separate from the view-id domain: "c" stands for the pin the user
\* moves to while the re-resolve lookup is in flight. None stands for no resolved
\* settings, so a paired name and an absent pairing are both representable.
PinNames == Ids \cup { "c" }

PinStates == PinNames \cup {None}

ApiStates ==
  {"idle", "waiting", "releasedPersisted", "releasedShared", "releasedTimedOut"}

Init ==
  /\ id = "temp"
  /\ asked = "temp"
  /\ reading = None
  /\ stale = None
  /\ loaded = FALSE
  /\ ready = FALSE
  /\ sharedByDesign = FALSE
  /\ api = "idle"
  /\ launches = 0
  /\ reads = 0
  /\ pin = "a"
  /\ persisted = "a"
  /\ newestPin = "a"
  /\ settingsFor = "none"
  /\ bufferMode = "persisted"
  /\ secondLookup = FALSE
  /\ savedDuringSecond = FALSE

\* A launch names an id this view does not hold: register it and start its read. A read
\* in flight does not stop it, because the newer id must own the view.
LaunchNamed(x) ==
  /\ x \in Ids
  /\ x # id
  /\ ~ready
\* Two registrations are enough to show every case, so bound the counter.
  /\ launches < MaxLaunches
  /\ asked' = x
  /\ (IF Mode # "JoinEveryLaunch" \/ reading = None
       THEN /\ id' = x
            /\ reading' = x
            /\ stale' = IF reading # None THEN reading ELSE stale
            /\ loaded' = FALSE
            /\ sharedByDesign' = FALSE
            /\ launches' = launches + 1
            /\ reads' = reads + 1
       ELSE /\ id' = id
            /\ reading' = reading
            /\ loaded' = loaded
            /\ sharedByDesign' = sharedByDesign
            /\ launches' = launches
            /\ stale' = stale
            /\ reads' = reads)
/\ UNCHANGED <<ready, api, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* A launch that names the id under registration, or names no usable id at all, joins
\* the read in flight: it settles nothing and starts nothing. The read it joins settles
\* readiness in its own step, so joining cannot leave a waiter without an outcome.
LaunchJoinsWhileReading ==
  /\ reading # None
  /\ ready' = IF Mode = "TrustRepeat" THEN TRUE ELSE ready
  /\ reads' = IF Mode = "ReloadOnRepeat" /\ reads < MaxLaunches THEN reads + 1 ELSE reads
/\ UNCHANGED <<id, asked, reading, loaded, sharedByDesign, api, launches, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* Nothing is in flight and the launch names nothing usable: the view runs on shared
\* state, and readiness settles now. NoFallbackResolve keeps the waiter waiting.
LaunchIdle ==
  /\ reading = None
  /\ sharedByDesign' = TRUE
  /\ ready' = IF Mode = "NoFallbackResolve" THEN FALSE ELSE TRUE
/\ UNCHANGED <<id, asked, reading, loaded, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* A launch names the id this view already holds with no read running: the registration
\* is over, so readiness settles now and nothing is read again.
LaunchSameIdSettles ==
  /\ reading = None
\* The view holds a registered id: the launch that owns it is already over.
  /\ id # "temp"
  /\ ready' = TRUE
/\ UNCHANGED <<id, asked, reading, loaded, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* The read lands: this view's own selections are installed, and readiness settles.
ReadDone ==
  /\ reading # None
  /\ reading' = None
  /\ loaded' = TRUE
  /\ ready' = TRUE
  /\ sharedByDesign' = FALSE
/\ UNCHANGED <<id, asked, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* The read failed: the id rolls back to the temporary name, the view falls back to
\* shared state, and readiness settles so a waiter is not stranded on a failed load.
ReadFailed ==
  /\ reading # None
  /\ id' = "temp"
  /\ reading' = None
  /\ loaded' = FALSE
  /\ ready' = TRUE
  /\ sharedByDesign' = TRUE
/\ UNCHANGED <<asked, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* An older read fails after a newer registration took the view. The older
\* registration no longer owns the rollback right, so the id the newer one named
\* stays and the buffer keeps what the newer read installed. Readiness belongs to the
\* newest read, so this action settles nothing (Gap 4). RollbackWithoutToken drops
\* the token and rolls the id back, which is what the parent code did.
StaleReadFailed ==
  /\ stale # None
  /\ id' = IF Mode = "RollbackWithoutToken" THEN "temp" ELSE id
  /\ stale' = None
/\ UNCHANGED <<asked, reading, ready, loaded, sharedByDesign, api, launches, reads, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* F7 and F8: the pin can move while the read is in flight. The first move starts a
\* re-resolve for the name the buffer now holds, and a move during it leaves the
\* settings being resolved for the older name. The re-resolve is a second await inside
\* the same read, so a mutation that completes during it is past the reconciliation the
\* first lookup ran.
ReResolveStarts(name) ==
  /\ reading # None
  /\ secondLookup = FALSE
  /\ name \in PinNames
  /\ name # persisted
  /\ pin' = name
  /\ newestPin' = name
  /\ settingsFor' = name
  /\ secondLookup' = TRUE
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, persisted, bufferMode, savedDuringSecond>>

PinMovesDuringReResolve(name) ==
  /\ reading # None
  /\ secondLookup = TRUE
  /\ name \in PinNames
  /\ name # pin
  /\ pin' = name
  /\ newestPin' = name
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, persisted, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* A field mutation completes while the re-resolve is in flight. It is a completed
\* mutation, so it outranks the value the read holds.
SaveDuringReResolve ==
  /\ reading # None
  /\ secondLookup = TRUE
  /\ savedDuringSecond' = TRUE
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup>>

\* The re-resolve settles. On reconciles the buffer again, so a saved field survives and
\* the settings are paired with the pin the buffer holds. NoSecondPass drops that
\* reconciliation, which also reverts the pin to the name the settings were resolved
\* for. NoDiscard keeps the settings paired with the older name.
SecondLookupSettles ==
  /\ reading # None
  /\ secondLookup = TRUE
  /\ bufferMode' =
    IF SecondPass = "NoSecondPass" \/ savedDuringSecond = FALSE THEN "persisted" ELSE "saved"
  /\ pin' = IF SecondPass = "NoSecondPass" THEN settingsFor ELSE pin
  /\ settingsFor' = IF SecondPass = "On" THEN pin ELSE settingsFor
  /\ secondLookup' = FALSE
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, persisted, newestPin, savedDuringSecond>>

\* API task creation begins to wait for this view's readiness.
ApiArrives ==
  /\ api = "idle"
  /\ api' = "waiting"
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* Readiness settles the waiter: the task sees whatever this view holds at that moment.
ApiReleased ==
  /\ api = "waiting"
  /\ ready
  /\ api' = IF loaded THEN "releasedPersisted" ELSE "releasedShared"
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

\* The bounded race in api.ts releases the waiter on shared state instead, an outcome
\* the code declares, so the invariant names it apart.
ApiTimedOut ==
  /\ api = "waiting"
  /\ api' = "releasedTimedOut"
/\ UNCHANGED <<id, asked, reading, loaded, ready, sharedByDesign, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

Next ==
  \/ \E x \in Ids : LaunchNamed(x)
  \/ LaunchJoinsWhileReading
  \/ LaunchIdle
  \/ LaunchSameIdSettles
  \/ ReadDone
  \/ ReadFailed
  \/ StaleReadFailed
  \/ ApiArrives
  \/ ApiReleased
  \/ ApiTimedOut
  \/ \E name \in PinNames : ReResolveStarts(name)
  \/ \E name \in PinNames : PinMovesDuringReResolve(name)
  \/ SaveDuringReResolve
  \/ SecondLookupSettles

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ id \in Names /\ asked \in Names
  /\ reading \in Names \cup {None}
  /\ stale \in Ids \cup {None}
  /\ loaded \in BOOLEAN /\ ready \in BOOLEAN /\ sharedByDesign \in BOOLEAN
  /\ api \in ApiStates
  /\ launches \in 0..MaxLaunches /\ reads \in 0..MaxLaunches
  /\ pin \in PinStates /\ persisted \in PinStates /\ newestPin \in PinStates
  /\ settingsFor \in PinStates
  /\ bufferMode \in { "persisted", "saved" }
  /\ secondLookup \in BOOLEAN /\ savedDuringSecond \in BOOLEAN

\* F1 and F2: a released task shows this view's own loaded state, or a fallback the
\* model declares: the bounded timeout, or a view that runs on shared state by design.
TaskSeesLoadedState ==
  api = "releasedShared" => sharedByDesign

\* F3: every persisted read belongs to a launch that registered an id. A joining launch
\* waits for the read that is already running instead of starting another one.
OneReadPerRegistration == reads = launches

\* F4: once a read is over, the id this view holds is the one its newest launch named.
NewestLaunchOwnsView == loaded /\ reading = None => id = asked

\* F6: a failed older registration must not take the id a newer registration named.
\* The harm is a buffer holding this view's selections while the id points at the
\* temporary key, so the next save writes under a key the view no longer uses.
NewerRegistrationKeepsId == loaded => id # "temp"

\* F7: a mutation that completed during the re-resolve lookup survives the assignment
\* that ends the read, and the pin the last save chose is not reverted.
SavedModeSurvives == savedDuringSecond /\ secondLookup = FALSE => bufferMode = "saved"

\* F7, second half: the pin the buffer holds is the one its newest choice named, so a
\* settle cannot walk it back to the name the settings were resolved for.
NewestPinChoiceSurvives == pin = newestPin

\* F8: settings the buffer holds are resolved for the pin the buffer holds, or the
\* buffer holds none, so one profile's credentials cannot sit under another's name.
\* Checked once the re-resolve is not in flight: while it runs the settings being
\* resolved belong to the older pin by construction, and the harm is the pairing the
\* load installs.
SettingsPairedWithCurrentPin == secondLookup = FALSE => (settingsFor = "none" \/ settingsFor = pin)

\* F5: a launch that can register nothing settles readiness, so API task creation does
\* not fall through to its timeout waiting for a state that never registers.
IdleFallbackSettles == sharedByDesign => ready

====
