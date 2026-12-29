---- MODULE ViewStateRegistration ----

\* Models the re-resolve and settings-pairing window inside loadViewState, in
\* src/core/webview/ClineProvider.ts.

\* Source: a pin move or a field save that lands while the second profile lookup
\* is in flight. Sink: the buffer the load installs, the mode it writes and the

\* settings pair it holds with the pin.

\* Code markers: branch docs/tla-gap-fix-view-state. Target policy: the load window
\* lives at vps2/f6-e2e-viewstate @ c88de490d9, not on main.

\* The registration, read, rollback and readiness rules live in
\* ViewStateOwnership.tla, which this module EXTENDS.

\* Its failures F1 to F6, its expectations and its receipts are kept there.

\* F7: a mutation that completes during the re-resolve lookup is lost: the load
\* final assignment replaces the live pin with the mode the read held.

\* The pin the last save chose reverts to the name the settings were resolved for.

\* F8: settings resolved for a pin the buffer no longer holds are paired with it,
\* so the view shows one profile credentials under another profile name.

\* Round-3 invariants: SavedModeSurvives and NewestPinChoiceSurvives (F7),
\* SettingsPairedWithCurrentPin (F8).

\* TypeOK is the state rule.

\* The ownership invariants TaskSeesLoadedState, OneReadPerRegistration,
\* NewestLaunchOwnsView, IdleFallbackSettles and NewerRegistrationKeepsId

\* come from ViewStateOwnership.tla and are checked by the same configs.

\* SecondPass On is the target rule for the re-resolve window: the settle
\* reconciles the buffer again and pairs settings with the pin the buffer holds.

\* NoSecondPass drops that reconciliation, which is what the parent code did;
\* NoDiscard keeps settings resolved for the older name paired with the newer pin.

\* Expected: Mode passes with the three round-3 invariants added.

\* NoSecondPass breaks SavedModeSurvives and NewestPinChoiceSurvives and nothing
\* else: the buffer keeps the mode the read held and the pin reverts.

\* NoDiscard breaks SettingsPairedWithCurrentPin and nothing else; no probe is
\* expected to break TypeOK, and no probe is expected to deadlock.

\* Configs: ViewStateRegistration.cfg must pass.

\* Must fail: .RepeatsSettleEarly, .RepeatStartsSecondRead, .JoinsANewerId,
\* .FallbackNeverSettles, .StaleFailureRollsBack, .NoSecondPassSavedMode,
\* .NoSecondPassNewestPin, .NoDiscard.

\* Only .NoSecondPassSavedMode, .NoSecondPassNewestPin and .NoDiscard map SecondPass;
\* the rest use the On default.

\* Result: the base config passes - Model checking completed. No error has been
\* found. - over 8467 states, 2257 distinct, depth 13.

\* NoSecondPass broke SavedModeSurvives and NewestPinChoiceSurvives only, with its
\* SettingsPairedWithCurrentPin probe passing; NoDiscard broke

\* SettingsPairedWithCurrentPin only, with its other two probes passing; each of
\* the five earlier configs broke the invariant its arm names.

\* The five earlier arms break: NoFallbackResolve IdleFallbackSettles,
\* JoinEveryLaunch and RollbackWithoutToken NewestLaunchOwnsView,

\* ReloadOnRepeat OneReadPerRegistration, TrustRepeat TaskSeesLoadedState.

\* The round-2 receipt recorded counts, not names; these are the names measured now.

\* No probe broke TypeOK and none deadlocked. State counts move run to run under
\* -workers auto, and TLC prints its fingerprint estimate per run, so quote

\* verdicts, not counts.

\* Round-1 receipt, moved with the ownership rules: Mode passed on 67 distinct
\* states at depth 7; no probe broke TypeOK.

\* Probe counts (states, depth): RepeatsSettleEarly 43, 5; RepeatStartsSecondRead
\* 7, 3; JoinsANewerId 16, 4; FallbackNeverSettles 4, 2; each broke its own

\* invariant and no other.

\* The shortest RepeatsSettleEarly counterexample - register a, a relaunch of a
\* settles readiness over the open read, then a release on shared state -

\* replays in the vitest row that registers the same view id again mid-load.

\* Round-2 gate: Spec.cfg passes (2257 distinct states); the seven variants fail
\* as designed. The expected-before statements stand in ViewStateOwnership.tla.

\* One refinement the first run forced: the pairing invariant fired on the
\* transient mismatch that exists while the re-resolve is in flight, so it is

\* guarded on secondLookup = FALSE - the harm it names is the pairing the load installs.

\* Review round 3: PR 1565 thread 4648093254: keep mutations that finish during
\* the second profile lookup. The re-resolve is a second await, and the

\* reconciliation does not run again after it. A reset-generation check cannot
\* see a field mutation, so only a second pass can.

\* Findings: 0 covered, 3 added (SavedModeSurvives, NewestPinChoiceSurvives,
\* SettingsPairedWithCurrentPin), 3 gaps.

\* Gap 5: the re-resolve is modelled inside one read window, so a read that fails
\* or an older read ending during a re-resolve is not a distinct interleaving;

\* a read that ends while one is pending freezes the dimension instead of forcing
\* the settle.

\* Gap 6: one pin move per load starts the re-resolve and one more move during it
\* is the deepest move representable.

\* Gap 7: the durable store is not modelled separately; the vitest row asserts
\* both halves of F7, the buffer and the stored map, because the harm is them

\* disagreeing after a save already persisted.

\* Cost: the eight-config sweep takes about 30 seconds of wall clock including JVM
\* startup (TLC 2.19, -workers auto, WSL java); the base search itself finishes

\* in under one second after startup.

\* Property test: the vitest rows in ClineProvider.spec.ts keep a mode saved
\* during the re-resolve, and discard the settings the re-resolve resolved when

\* the pin moves again during it (F7 and F8 inside one load).

\* Not modeled here: a second view that holds an id, dispose and the webview;
\* see ViewStateOwnership.tla. This spec checks the model, not the code.

\* MC: the base cfg drops the mode assignments; each variant maps Mode or
\* SecondPass through ViewStateRegistrationMC. The body holds the defaults.

\* The Mode default now lives in ViewStateOwnership.tla and the SecondPass
\* default here. The split moved definitions by subsystem and changed no rule.

EXTENDS ViewStateOwnership

SecondPass == "On"

\* The pin domain is separate from the view-id domain: "c" stands for the pin the user
\* moves to while the re-resolve lookup is in flight. None stands for no resolved


\* settings, so a paired name and an absent pairing are both representable.
PinNames == Ids \cup { "c" }

PinStates == PinNames \cup {None}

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
====
