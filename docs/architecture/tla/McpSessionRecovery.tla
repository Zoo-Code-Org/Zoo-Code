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
(* Invariant RecoveryBounded: no caller rebuilds twice.                        *)
(* Invariant OAuthDataPreserved: stored OAuth data survives every state.       *)
(* Invariant SingleFlight: never more than one rebuild in flight.              *)
(* Invariant RebuildNeedsSessioned404: every rebuild follows a request that    *)
(* carried a session id.                                                       *)
(* Invariant ServerSessionNeedsEndpoint: a server session exists only while    *)
(* the endpoint is up.                                                         *)
(* Invariant NoDispatchWhileConnecting: no caller enters "retrying" as the     *)
(* outcome of an OAuth-pending rebuild; such a rebuild fails the call.         *)
(* Invariant WebviewNotifiedOfFinish: the webview is never left on             *)
(* "connecting" while a live session exists, no rebuild is in flight, and no   *)
(* rebuild returned OAuth-pending (that "connecting" is truthful).             *)
(* Invariant RebuildFromFreshEntry: no rebuild completes from an entry that    *)
(* settings made stale.                                                        *)
(* Invariant RetryKeepsSource: no retry lands on a source other than the one   *)
(* captured for the original request.                                          *)
(* Invariant NoRebuildAfterDispose: no rebuild registers after a dispose.      *)
(* Model-checking settings (sabotage switches, gates, the exploration cap)     *)
(* live in McpSessionRecoveryMC.tla; this module is the contract only.         *)
(* Expected: base passes. Each MC variant cfg fails the invariant it names.    *)
(* Results: base passes 6344 distinct states (~19k generated, ~2 s). Variants  *)
(* fail their named invariant: RebuildLoop 2561, OAuthWipe 184, DoubleFlight   *)
(* 1250, UnsessionedRebuild 138, UplinkIgnore 399, PendingRetry 400,           *)
(* WebviewStuck 691, StaleEntry 691, MisdirectedRetry 1741 (trace reaches      *)
(* AddProjectShadow before the retry), DisposeRebuild 691. Base counterexample *)
(* notes: two false alarms removed while tuning - an unsessioned call can      *)
(* open a server session during an OAuth-pending rebuild (truthful webview     *)
(* "connecting"), and a retry granted before a later pending rebuild is not a  *)
(* pending dispatch; both led to refined predicates, not deleted checks.       *)
(* Cost: spec plus cfgs about 60 agent minutes; TLC runs under 60 s total.     *)
(* Simplified: the rebuilt latch is rebuildCount[c] = 0, and one Send models   *)
(* sessioned and sessionless calls.                                            *)
(* Not modeled: OAuth flows, OAuth-pending waits, request payloads, timeouts,  *)
(* the SSE transport, stdio servers, promise-map internals (single-flight is   *)
(* one shared flight flag). Review ratchet (PR 2885 round 1): covered 1,       *)
(* added 6, gap 0. Covered: OAuth test fidelity (thread 4819306804) - the      *)
(* OAuthDataPreserved invariant already expresses that failure. Added:         *)
(* threads 4819306800, 4819306812, 4819306815, 4819306817, 4819306808, and     *)
(* the pre-merge Lifecycle Resource Cleanup check.                             *)

EXTENDS Naturals

CONSTANTS Callers

VARIABLES endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned,
          projectShadow, pinned, pendingResult, pendingDispatch, disposed,
          entryUsable, webviewConnecting, misdirected, staleRebuild,
          rebuiltAfterDispose
vars == <<endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned, projectShadow,
          pinned, pendingResult, pendingDispatch, disposed, entryUsable,
          webviewConnecting, misdirected, staleRebuild, rebuiltAfterDispose>>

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

(* Environment: the server may evict the idle session or restart any time,     *)
(* and a redeploy can take the endpoint down or bring it back.                 *)
EvictSession ==
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<endpointUp, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

DeployDown ==
  /\ endpointUp' = FALSE
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<csession, cstate, carried, rebuildCount, flights,
                 oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

DeployUp ==
  /\ endpointUp' = TRUE
  /\ UNCHANGED <<sessionOnServer, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

(* updateServerConnections admits a same-named project server at any time.     *)
AddProjectShadow ==
  /\ ~projectShadow
  /\ projectShadow' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

(* A settings update removes, replaces, or disables the captured entry.        *)
SettingsInvalidatesEntry ==
  /\ entryUsable
  /\ entryUsable' = FALSE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, disposed, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

(* McpHub.dispose() during a rebuild.                                          *)
Dispose ==
  /\ ~disposed
  /\ disposed' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

(* A tool call goes out carrying whatever session id the transport holds.      *)
Send(c) ==
  /\ cstate[c] = "ready"
  /\ cstate' = [cstate EXCEPT ![c] = "sent"]
  /\ carried' = [carried EXCEPT ![c] = csession]
  /\ pinned' = [pinned EXCEPT ![c] = IF projectShadow THEN "project" ELSE "global"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pendingResult, pendingDispatch,
                 disposed, entryUsable, webviewConnecting, misdirected,
                 staleRebuild, rebuiltAfterDispose>>

(* Reply: success, a sessioned 404 (expired session), or an unsessioned 404    *)
(* (endpoint missing). A fresh initialize creates the server session.          *)
Reply(c) ==
  /\ cstate[c] = "sent"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF carried[c]
        THEN (IF sessionOnServer THEN "done" ELSE "errored404")
        ELSE (IF endpointUp THEN "done" ELSE "errored404")]
  /\ sessionOnServer' = IF ~carried[c] /\ endpointUp THEN TRUE ELSE sessionOnServer
  /\ UNCHANGED <<endpointUp, csession, carried, rebuildCount, flights,
                 oauthData, unsessioned, projectShadow, pinned, pendingResult, pendingDispatch,
                 disposed, entryUsable, webviewConnecting, misdirected,
                 staleRebuild, rebuiltAfterDispose>>

(* Boundaries the MC module overrides to inject one defect at a time.          *)
RecoverEligible(c) == carried[c]
FlightGate == flights = 0
RebuiltGate(c) == rebuildCount[c] = 0
OAuthKeep == oauthData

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
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

(* A 404 that must not recover surfaces as the tool call error.                *)
Surface(c) ==
  /\ cstate[c] = "errored404"
  /\ ~RecoverEligible(c) \/ ~entryUsable
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

(* The shared rebuild completes: fresh initialize succeeded, new session on    *)
(* both sides. The endpoint is up, the entry is fresh, the hub is live.        *)
(* Callers that were recovering or waiting on the shared flight retry once.    *)
Rebuilt ==
  /\ flights > 0
  /\ endpointUp
  /\ entryUsable
  /\ ~disposed
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

(* The rebuild failed or was skipped: the recovery promise rejects and every   *)
(* waiting caller surfaces the failure. The webview gets the terminal state.   *)
RebuiltFail ==
  /\ flights > 0
  /\ flights' = 0
  /\ csession' = FALSE
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

(* The retry after recovery: success, or a second 404 surfaces (bounded).      *)
Retry(c) ==
  /\ cstate[c] = "retrying"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer
        THEN "done"
        ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose>>

Next ==
  \/ EvictSession \/ DeployDown \/ DeployUp
  \/ AddProjectShadow \/ SettingsInvalidatesEntry \/ Dispose
  \/ \E c \in Callers : Send(c) \/ Reply(c) \/ Recover(c)
                        \/ Surface(c) \/ Retry(c)
  \/ Rebuilt \/ RebuiltFail \/ RebuiltOAuthPending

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

RecoveryBounded == \A c \in Callers : rebuildCount[c] <= 1
OAuthDataPreserved == oauthData
SingleFlight == flights <= 1
RebuildNeedsSessioned404 == \A c \in Callers : ~unsessioned[c]
ServerSessionNeedsEndpoint == sessionOnServer => endpointUp
NoDispatchWhileConnecting == \A c \in Callers : ~pendingDispatch[c]
WebviewNotifiedOfFinish == ~((webviewConnecting /\ sessionOnServer /\ flights = 0) /\ ~pendingResult)
RebuildFromFreshEntry == ~staleRebuild
RetryKeepsSource == \A c \in Callers : ~misdirected[c]
NoRebuildAfterDispose == ~rebuiltAfterDispose

====
