---- MODULE ViewStateOwnership ----

\* Models view-state registration in src/core/webview/ClineProvider.ts.

\* Source: a launch message names a view id; registerAndLoadViewState starts
\* the persisted read. Sink: the API task in src/extension/api.ts.

\* Code markers: branch docs/tla-gap-fix-view-state. Target policy: the helpers and
\* the readiness rows live at vps2/f6-e2e-viewstate @ c88de490d9, not on main.

\* A read and a registration are one step: the re-key and the profile lookup
\* collapse into it.

\* F1: a relaunch naming the id under registration settles readiness while that
\* read is open, so the task starts on shared defaults.

\* F2: a relaunch naming no usable id settles readiness while a read is open.

\* F3: a relaunch starts its own read, so two reads for one id run at once.

\* F4: a launch naming a different id is swallowed by a join, so that id never
\* registers.

\* F5: a launch with no usable id and nothing in flight leaves readiness unsettled,
\* so API task creation falls through to its timeout.

\* F6: a registration whose read fails after a newer registration named its own id
\* rolls that id back to temp, so the next save persists under a stale key.

\* Invariants, each the opposite of one failure: TaskSeesLoadedState (F1, F2),
\* OneReadPerRegistration (F3), NewestLaunchOwnsView (F4), IdleFallbackSettles (F5).

\* NewerRegistrationKeepsId (F6) is the harm the round-2 thread names.

\* Mode Join is the target rule: a launch naming the id under registration, or
\* naming no usable id, joins the read in flight and settles nothing.

\* A launch naming another id registers it and starts its own read, even while
\* an older read is open.

\* Sabotage constants: TrustRepeat settles readiness on a joining launch;
\* ReloadOnRepeat starts a second read for it.

\* JoinEveryLaunch also joins a launch that names another id; NoFallbackResolve
\* leaves a nothing-registers launch unsettled.

\* RollbackWithoutToken drops the registration token, so a failed older read
\* rolls the id back even when a newer registration owns it, as the parent code did.

\* Expected: Mode passes; each probe breaks only the invariant its arm names:
\* TrustRepeat TaskSeesLoadedState, ReloadOnRepeat OneReadPerRegistration.

\* JoinEveryLaunch breaks NewestLaunchOwnsView; NoFallbackResolve breaks
\* IdleFallbackSettles only. No probe may break TypeOK or deadlock.

\* Cost: the five in-directory runs take 5 seconds of wall clock for the whole
\* gate (TLC 2.19, one worker, WSL java); each single run about one second.

\* Two model fixes came before the pass: the mode arms were guarded
\* conjunctions, which switched the joining launch off in the base mode.

\* Both counters needed bounds before TypeOK stopped firing on runs that
\* registered a third time.

\* Review: PR 1565 thread 4648093246: a repeat registration of the same view id
\* waits for the running hydration; the immediate fallback stays for a nameless launch.

\* Round-1 findings: 0 covered, 4 added (TaskSeesLoadedState, IdleFallbackSettles,
\* OneReadPerRegistration, NewestLaunchOwnsView), 3 gaps.

\* Gap 1: readiness is a one-shot promise, so a retry registration after a
\* settled one is not modeled; the vitest retry row covers that path in code.

\* Gap 2: the ownership check for an id another live view holds, and the oversized
\* and non-string arms, keep the immediate resolve and are not modeled.

\* Gap 3: dispose and the bounded API timer appear as declared outcomes
\* (ReadFailed, ApiTimedOut), not as timers or as a second actor.

\* Review round 2: PR 1565 thread 4648093251: do not roll back a newer view
\* registration; both rollback paths restored the previous id unconditionally.

\* Round-2 findings: 0 covered, 1 added (NewerRegistrationKeepsId), 1 gap.

\* Expected: Mode passes with NewerRegistrationKeepsId added; RollbackWithoutToken
\* breaks it and NewestLaunchOwnsView only; no TypeOK break; no deadlock.

\* Gap 4: readiness is one resolve shared by every registration, so an older
\* registration finally can settle it while a newer read is open; not modeled.

\* Ratchet (PR 2959, thread 5015448864): 1 added, 0 covered, 0 gap. The marker
\* names the revision in this header and in ViewStateRegistration.tla.

\* Property tests: the vitest rows in ClineProvider.spec.ts keep
\* viewStateReadiness pending on a repeat or blank id (F1, F2, F5).

\* The F6 rows keep the id a newer registration owns when an older read or an
\* older re-key write fails.

\* Not modeled: a second view that holds an id, the webview, the re-key, the
\* profile lookup, fields a user changes during a read, and dispose.

\* This module holds the ownership and claim rules; ViewStateRegistration.tla
\* EXTENDS it and holds the re-resolve and settings rules. The split moved no rule.

\* Configs: none for this module; the base cfg and its seven variants check
\* ViewStateRegistrationMC, whose Mode default comes from here.

\* Result: measured there. The round-1 gate passed with Mode on 67 distinct
\* states, depth 7; each round-1 probe failed on its own invariant only.

\* Round receipts for both rounds, with state counts, stand in
\* ViewStateRegistration.tla.

\* SiblingOverlayOwnership.tla still carries its own 1 gap - the accepted
\* absence is measured but not gateable - and this cell did not close it.

\* Null results: no probe found a join that cannot be resumed, so the expected
\* absence of a deadlock holds; no expected failure came back null.

EXTENDS Naturals

\* None stands for an id that no read covers.
None == "none"

Mode == "Join"

Ids == { "a", "b" }

\* Two launches are enough: one read that runs, and one message that arrives
\* while it runs.


MaxLaunches == 2

VARIABLES id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond

vars == <<id, asked, reading, loaded, ready, sharedByDesign, api, launches, reads, stale, pin, persisted, newestPin, settingsFor, bufferMode, secondLookup, savedDuringSecond>>

Names == Ids \cup {"temp"}

ApiStates ==
  {"idle", "waiting", "releasedPersisted", "releasedShared", "releasedTimedOut"}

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

\* F5: a launch that can register nothing settles readiness, so API task creation does
\* not fall through to its timeout waiting for a state that never registers.

IdleFallbackSettles == sharedByDesign => ready
====
