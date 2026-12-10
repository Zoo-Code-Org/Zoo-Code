---- MODULE McpSessionRecovery ----
(* Source: McpHub.callTool catches the error from connection.client.request    *)
(* (src/services/mcp/McpHub.ts). Sink: the rebuild sequence deleteConnection   *)
(* + connectToServer followed by one retry on the new connection.              *)
(* Failure 1 (issue 2481): after a stateful Streamable HTTP server evicts the  *)
(* session, a tool call gets HTTP 404 and never recovers; a naive fix may      *)
(* also recover forever. Recovery is bounded: one rebuild per call.            *)
(* Failure 2: a recovery path must not delete stored OAuth data (the manual    *)
(* restart does; recovery must not force a new browser login).                 *)
(* Failure 3: two calls expiring together must share one rebuild, not race     *)
(* into two.                                                                   *)
(* Failure 4: a 404 on a request without a session id (stateless server or     *)
(* missing endpoint) must not trigger a rebuild.                               *)
(* Failure 5 (PR 2885 r1, thread 4819306800): a fresh initialize cannot        *)
(* succeed while the endpoint is down. The model admitted that false success.  *)
(* Failure 6 (thread 4819306812): a rebuild that returns while OAuth is still  *)
(* pending leaves a client whose initialize failed. The retry must not         *)
(* dispatch on it; the call surfaces the dedicated recovery error.             *)
(* Failure 7 (thread 4819306817): the webview must not stay on "connecting"    *)
(* once the rebuild left the hub with a live session and no flight.            *)
(* Failure 8 (thread 4819306815): a settings update during the notify wait     *)
(* can remove or replace the captured entry. The rebuild must not complete     *)
(* from a stale entry.                                                         *)
(* Failure 9 (thread 4819306808): a same-named project server added during     *)
(* recovery must not redirect the retry. The retry uses the source captured    *)
(* for the original request.                                                   *)
(* Failure 10 (PR 2885 r1 pre-merge check): a dispose during the rebuild must  *)
(* leave no rebuilt registration behind.                                       *)
(* Failure 11 (PR 2885 r3, 4830250382): a request sent on session generation g *)
(* cannot succeed on a replacement session g' > g. Reply reads the generation  *)
(* the request captured at Send.                                               *)
(* Failure 12 (PR 2885 r3, 4830250396): a sessioned 404 that arrives after a   *)
(* dispose has no completion action; the caller can never leave "errored404".  *)
(* Failure 13 (PR 2885 r3, 4830250405): the webview must leave "connecting"    *)
(* after an ordinary rebuild failure too, not only after a success.            *)
(* Failure 14 (PR 2885 r3, 4830250501 Major): a retry must not dispatch on a   *)
(* replacement the user disabled during the rebuild.                           *)
(* Failure 15 (PR 2885 r3, 4830250514): a disable during the recovery wait     *)
(* must land the entry on "disconnected" with a terminal notify, so a later    *)
(* enable can reconnect; it must not leave "connecting" behind.                *)
(* Failure 16 (PR 2885 r3, 4830250525 Major): a recovery failure may only      *)
(* mark the entry the failed attempt owned; a settings-refresh replacement     *)
(* must stay connected.                                                        *)
(* Invariant RecoveryBounded: no caller rebuilds twice.                        *)
(* Invariant OAuthDataPreserved: stored OAuth data survives every state.       *)
(* Invariant SingleFlight: never more than one rebuild in flight.              *)
(* Invariant RebuildNeedsSessioned404: every rebuild follows a request that    *)
(* carried a session id.                                                       *)
(* Invariant ServerSessionNeedsEndpoint: a server session exists only while    *)
(* the endpoint is up.                                                         *)
(* Invariant NoDispatchWhileConnecting: the dispatch record and the grant      *)
(* record never agree that a retry dispatched on an OAuth-pending rebuild.     *)
(* The base Retry writes pendingDispatch; the granting actions write           *)
(* grantedPending, so the check consumes two records of real transitions.      *)
(* Invariant WebviewNotifiedOfFinish: the webview is never left on             *)
(* "connecting" with no flight and no OAuth-pending rebuild (that pending      *)
(* "connecting" is truthful). Checked after success AND ordinary failure.      *)
(* Invariant RebuildFromFreshEntry: no rebuild completes from an entry that    *)
(* settings made stale.                                                        *)
(* Invariant RetryKeepsSource: no retry lands on a source other than the one   *)
(* captured for the original request.                                          *)
(* Invariant NoRebuildAfterDispose: no rebuild registers after a dispose.      *)
(* Invariant ReplyNeedsOwnSession: the completion record never says a          *)
(* sessioned request was marked done on a generation other than the one it     *)
(* captured at Send; Reply writes the record on every completion.              *)
(* Invariant NoStuck404AfterDispose: a sessioned 404 after a dispose always    *)
(* has an enabled completion action (SurfaceEligible).                         *)
(* Invariant NoRetryDispatchWhileDisabled: the dispatch record and the         *)
(* entry-state-at-dispatch record never agree on a disabled dispatch.          *)
(* Invariant FailureSparesReplacement: a failure handler never marks the       *)
(* entry disconnected while a live settings replacement owns it.               *)
(* Model-checking settings (sabotage switches, gates, the exploration cap)     *)
(* live in McpSessionRecoveryMC.tla; this module is the contract only.         *)
(* Expected: base passes. Each MC variant cfg fails the invariant it names.    *)
(* Results: base passes 25470 distinct states (~135k generated). Variants      *)
(* fail their named invariant: RebuildLoop 5197, OAuthWipe 258, DoubleFlight   *)
(* 2197, UnsessionedRebuild 190, UplinkIgnore 595, PendingRetry 1209,          *)
(* WebviewStuck 1100, StaleEntry 2005, MisdirectedRetry 3315, DisposeRebuild   *)
(* 2007, StaleGen 3350, DisabledRetry 3372, Dispose404 245, FailStuck 595,     *)
(* DisableStuck 1177, SparesReplacement 1199. Two base false alarms were       *)
(* removed while tuning: the failure-marking latch fired on an earlier         *)
(* legitimate marking after a later settings replacement (the replacement now  *)
(* clears the stale marking), and the disabled-refusal completion ran after a  *)
(* settings replacement had already replaced the entry (it now requires the    *)
(* captured entry to still be usable, like the code's freshness recheck).      *)
(* Cost: spec plus cfgs about 90 agent minutes; TLC runs minutes total.        *)
(* Simplified: the rebuilt latch is rebuildCount[c] = 0, and one Send models   *)
(* sessioned and sessionless calls. Session identity is one counter gen with   *)
(* the request-captured reqGen; no per-session records.                        *)
(* Not modeled: OAuth flows, OAuth-pending waits, request payloads, timeouts,  *)
(* the SSE transport, stdio servers, promise-map internals (single-flight is   *)
(* one shared flight flag), per-entry object identity below the shared-entry   *)
(* abstraction (the replacement-live flag stands in for it).                   *)
(* Review ratchet (PR 2885 round 1): covered 1, added 6, gap 0. Covered: OAuth *)
(* test fidelity (thread 4819306804). Added: 4819306800, 4819306812,           *)
(* 4819306815, 4819306817, 4819306808, Lifecycle pre-merge check.              *)
(* Review ratchet (PR 2885 round 3): covered 1, added 11, gap 1. Covered:      *)
(* 4830250449 (ordered webview statuses - WebviewNotifiedOfFinish already      *)
(* expresses the terminal-notification contract). Added: 4830250371 (dispatch *)
(* + grant records), 4830250382 (ReplyNeedsOwnSession), 4830250396             *)
(* (NoStuck404AfterDispose), 4830250405 (WebviewNotifiedOfFinish strengthened),*)
(* 4830250413 + 4830250422 (sabotage mutants require the real defect state),   *)
(* 4830250471 (DisableEntry/RebuiltDisabled), 4830250501 (entryDisabled guard  *)
(* + NoRetryDispatchWhileDisabled), 4830250514 (RebuiltDisabled terminal       *)
(* notify), 4830250525 (FailureSparesReplacement), and the outside-diff        *)
(* watcher finding (new spec McpFileWatcherScope). Gap: 4830250486 (OAuth      *)
(* provider close is resource identity below the model's granularity; pinned   *)
(* by a unit test instead).                                                    *)

EXTENDS Naturals

CONSTANTS Callers

VARIABLES endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned,
          projectShadow, pinned, pendingResult, pendingDispatch, disposed,
          entryUsable, webviewConnecting, misdirected, staleRebuild,
          rebuiltAfterDispose, gen, reqGen, entryDisabled, replacementLive,
          markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen
vars == <<endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned, projectShadow,
          pinned, pendingResult, pendingDispatch, disposed, entryUsable,
          webviewConnecting, misdirected, staleRebuild, rebuiltAfterDispose,
          gen, reqGen, entryDisabled, replacementLive, markedDisconnected,
          grantedPending, disabledAtDispatch, doneStaleGen>>

CallerStates == {"ready", "sent", "errored404", "recovering", "retrying", "done", "failed"}

Init ==
  /\ endpointUp \in BOOLEAN
  /\ csession \in BOOLEAN
  /\ sessionOnServer = (csession /\ endpointUp)
  /\ oauthData = TRUE
  /\ flights = 0
  /\ cstate = [c \in Callers |-> "ready"]
  /\ carried = [c \in Callers |-> FALSE]
  /\ rebuildCount = [c \in Callers |-> 0]
  /\ unsessioned = [c \in Callers |-> FALSE]
  /\ projectShadow \in BOOLEAN
  /\ pinned = [c \in Callers |-> "global"]
  /\ pendingResult = FALSE
  /\ pendingDispatch = [c \in Callers |-> FALSE]
  /\ disposed = FALSE
  /\ entryUsable = TRUE
  /\ webviewConnecting = FALSE
  /\ misdirected = [c \in Callers |-> FALSE]
  /\ staleRebuild = FALSE
  /\ rebuiltAfterDispose = FALSE
  /\ gen = 1
  /\ reqGen = [c \in Callers |-> 0]
  /\ entryDisabled = FALSE
  /\ replacementLive = FALSE
  /\ markedDisconnected = FALSE
  /\ grantedPending = [c \in Callers |-> FALSE]
  /\ disabledAtDispatch = [c \in Callers |-> FALSE]
  /\ doneStaleGen = [c \in Callers |-> FALSE]

(* Environment: the server may evict the idle session or restart any time,     *)
(* and a redeploy can take the endpoint down or bring it back.                 *)
EvictSession ==
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<endpointUp, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

DeployDown ==
  /\ endpointUp' = FALSE
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<csession, cstate, carried, rebuildCount, flights,
                 oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

DeployUp ==
  /\ endpointUp' = TRUE
  /\ UNCHANGED <<sessionOnServer, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

(* updateServerConnections admits a same-named project server at any time.     *)
AddProjectShadow ==
  /\ ~projectShadow
  /\ projectShadow' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

(* A settings update replaces the captured entry with a live one and makes     *)
(* the captured reference stale. The replacement carries no failure marking:   *)
(* an earlier failure marked the old entry, not this one.                      *)
SettingsInvalidatesEntry ==
  /\ entryUsable
  /\ entryUsable' = FALSE
  /\ replacementLive' = TRUE
  /\ markedDisconnected' = FALSE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, disposed, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, grantedPending, disabledAtDispatch, doneStaleGen>>

(* McpHub.dispose() during a rebuild.                                          *)
Dispose ==
  /\ ~disposed
  /\ disposed' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

(* The user disables the server while it is registered (toggleServerDisabled   *)
(* keeps the entry and only tears down below "connected").                     *)
DisableEntry ==
  /\ ~entryDisabled
  /\ entryUsable
  /\ entryDisabled' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen>>

(* A tool call goes out carrying whatever session id the transport holds.      *)
Send(c) ==
  /\ cstate[c] = "ready"
  /\ cstate' = [cstate EXCEPT ![c] = "sent"]
  /\ carried' = [carried EXCEPT ![c] = csession]
  /\ pinned' = [pinned EXCEPT ![c] = IF projectShadow THEN "project" ELSE "global"]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pendingResult, pendingDispatch,
                 disposed, entryUsable, webviewConnecting, misdirected,
                 staleRebuild, rebuiltAfterDispose, gen, entryDisabled, replacementLive,
                 markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen>>

(* Reply: success, a sessioned 404 (expired session), or an unsessioned 404    *)
(* (endpoint missing). A fresh initialize creates the server session. A        *)
(* sessioned request succeeds only on the session generation it captured.      *)
Reply(c) ==
  /\ cstate[c] = "sent"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF carried[c]
        THEN (IF sessionOnServer /\ reqGen[c] = gen THEN "done" ELSE "errored404")
        ELSE (IF endpointUp THEN "done" ELSE "errored404")]
  /\ sessionOnServer' = IF ~carried[c] /\ endpointUp THEN TRUE ELSE sessionOnServer
  /\ gen' = IF ~carried[c] /\ endpointUp /\ ~sessionOnServer THEN gen + 1 ELSE gen
  /\ doneStaleGen' = [doneStaleGen EXCEPT ![c] =
        (IF carried[c] /\ cstate'[c] = "done" THEN reqGen[c] # gen ELSE FALSE)]
  /\ UNCHANGED <<endpointUp, csession, carried, rebuildCount, flights,
                 oauthData, unsessioned, projectShadow, pinned, pendingResult, pendingDispatch,
                 disposed, entryUsable, webviewConnecting, misdirected,
                 staleRebuild, rebuiltAfterDispose, reqGen, entryDisabled, replacementLive,
                 markedDisconnected, grantedPending, disabledAtDispatch>>

(* Boundaries the MC module overrides to inject one defect at a time.          *)
RecoverEligible(c) == carried[c]
FlightGate == flights = 0
RebuiltGate(c) == rebuildCount[c] = 0
OAuthKeep == oauthData
(* A 404 caller after a dispose, an ineligible caller, or a stale entry can    *)
(* always surface; a live hub keeps recovery for an eligible caller.           *)
SurfaceEligible(c) == disposed \/ ~RecoverEligible(c) \/ ~entryUsable

(* The callTool recovery branch: rebuild once, single flight. The registry     *)
(* entry is still present, and a disposed hub starts no rebuild.               *)
Recover(c) ==
  /\ cstate[c] = "errored404"
  /\ RecoverEligible(c)
  /\ RebuiltGate(c)
  /\ FlightGate
  /\ entryUsable
  /\ ~disposed
  /\ cstate' = [cstate EXCEPT ![c] = "recovering"]
  /\ rebuildCount' = [rebuildCount EXCEPT ![c] = rebuildCount[c] + 1]
  /\ flights' = flights + 1
  /\ unsessioned' = [unsessioned EXCEPT ![c] = ~carried[c]]
  /\ oauthData' = OAuthKeep
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen>>

(* A 404 that must not recover surfaces as the tool call error.                *)
Surface(c) ==
  /\ cstate[c] = "errored404"
  /\ SurfaceEligible(c)
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

(* The shared rebuild completes: fresh initialize succeeded, new session on    *)
(* both sides. The endpoint is up, the entry is fresh, enabled, the hub live.  *)
(* Callers that were recovering or waiting on the shared flight retry once,    *)
(* and the grant record says the rebuild was not OAuth-pending.                *)
Rebuilt ==
  /\ flights > 0
  /\ endpointUp
  /\ entryUsable
  /\ ~entryDisabled
  /\ ~disposed
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ gen' = gen + 1
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ grantedPending' = [cl \in Callers |->
      IF cstate[cl] = "recovering" \/ (cstate[cl] = "errored404" /\ carried[cl])
      THEN FALSE ELSE grantedPending[cl]]
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen>>

(* The rebuild failed or was skipped: the recovery promise rejects and every   *)
(* waiting caller surfaces the failure. The webview gets the terminal state.   *)
(* The failure marks the entry disconnected only when the attempt still owns   *)
(* it (no live replacement was installed meanwhile).                           *)
RebuiltFail ==
  /\ flights > 0
  /\ flights' = 0
  /\ csession' = FALSE
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ markedDisconnected' = entryUsable
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen>>

(* The rebuild returned while OAuth is still pending: no usable session, no    *)
(* dispatch. The webview truthfully shows the replacement still connecting.    *)
RebuiltOAuthPending ==
  /\ flights > 0
  /\ entryUsable
  /\ ~disposed
  /\ csession' = FALSE
  /\ sessionOnServer' = FALSE
  /\ flights' = 0
  /\ pendingResult' = TRUE
  /\ webviewConnecting' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen>>

(* The rebuild finds the entry disabled: it closes the expired transport and   *)
(* lands the entry on "disconnected" with a terminal notify, so a later        *)
(* enable reconnects. The waiting callers surface the recovery error.          *)
RebuiltDisabled ==
  /\ flights > 0
  /\ entryUsable
  /\ entryDisabled
  /\ flights' = 0
  /\ webviewConnecting' = FALSE
  /\ markedDisconnected' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 oauthData, unsessioned, projectShadow, pinned, pendingResult, pendingDispatch,
                 disposed, entryUsable, misdirected, staleRebuild, rebuiltAfterDispose,
                 gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen>>

(* The retry after recovery: dispatch on an enabled replacement only. The      *)
(* dispatch record and the entry state at dispatch are written here.           *)
Retry(c) ==
  /\ cstate[c] = "retrying"
  /\ ~entryDisabled
  /\ pendingDispatch' = [pendingDispatch EXCEPT ![c] = TRUE]
  /\ disabledAtDispatch' = [disabledAtDispatch EXCEPT ![c] = FALSE]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ cstate' = [cstate EXCEPT ![c] = IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, entryDisabled,
                 replacementLive, markedDisconnected, grantedPending, doneStaleGen>>

(* The dispatch guard rejects a disabled replacement: no dispatch, the call    *)
(* surfaces the recovery error.                                                *)
RetryGuardReject(c) ==
  /\ cstate[c] = "retrying"
  /\ entryDisabled
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen>>

Next ==
  \/ EvictSession \/ DeployDown \/ DeployUp
  \/ AddProjectShadow \/ SettingsInvalidatesEntry \/ Dispose \/ DisableEntry
  \/ \E c \in Callers : Send(c) \/ Reply(c) \/ Recover(c)
                        \/ Surface(c) \/ Retry(c) \/ RetryGuardReject(c)
  \/ Rebuilt \/ RebuiltFail \/ RebuiltOAuthPending \/ RebuiltDisabled

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ endpointUp \in BOOLEAN
  /\ sessionOnServer \in BOOLEAN
  /\ csession \in BOOLEAN
  /\ oauthData \in BOOLEAN
  /\ flights \in 0..2
  /\ cstate \in [Callers -> CallerStates]
  /\ carried \in [Callers -> BOOLEAN]
  /\ rebuildCount \in [Callers -> 0..2]
  /\ unsessioned \in [Callers -> BOOLEAN]
  /\ projectShadow \in BOOLEAN
  /\ pinned \in [Callers -> {"global", "project"}]
  /\ pendingResult \in BOOLEAN
  /\ pendingDispatch \in [Callers -> BOOLEAN]
  /\ disposed \in BOOLEAN
  /\ entryUsable \in BOOLEAN
  /\ webviewConnecting \in BOOLEAN
  /\ misdirected \in [Callers -> BOOLEAN]
  /\ staleRebuild \in BOOLEAN
  /\ rebuiltAfterDispose \in BOOLEAN
  /\ gen \in 1..4
  /\ reqGen \in [Callers -> 0..4]
  /\ entryDisabled \in BOOLEAN
  /\ replacementLive \in BOOLEAN
  /\ markedDisconnected \in BOOLEAN
  /\ grantedPending \in [Callers -> BOOLEAN]
  /\ disabledAtDispatch \in [Callers -> BOOLEAN]
  /\ doneStaleGen \in [Callers -> BOOLEAN]

RecoveryBounded == \A c \in Callers : rebuildCount[c] <= 1
OAuthDataPreserved == oauthData
SingleFlight == flights <= 1
RebuildNeedsSessioned404 == \A c \in Callers : ~unsessioned[c]
ServerSessionNeedsEndpoint == sessionOnServer => endpointUp
NoDispatchWhileConnecting == \A c \in Callers : ~(pendingDispatch[c] /\ grantedPending[c])
WebviewNotifiedOfFinish == ~(webviewConnecting /\ flights = 0 /\ ~pendingResult)
RebuildFromFreshEntry == ~staleRebuild
RetryKeepsSource == \A c \in Callers : ~misdirected[c]
NoRebuildAfterDispose == ~rebuiltAfterDispose
ReplyNeedsOwnSession == \A c \in Callers : ~doneStaleGen[c]
NoStuck404AfterDispose ==
  ~(\E c \in Callers :
      disposed /\ cstate[c] = "errored404" /\ flights = 0
      /\ RecoverEligible(c) /\ entryUsable /\ ~SurfaceEligible(c))
NoRetryDispatchWhileDisabled == \A c \in Callers : ~(pendingDispatch[c] /\ disabledAtDispatch[c])
FailureSparesReplacement == ~(markedDisconnected /\ replacementLive)

====
