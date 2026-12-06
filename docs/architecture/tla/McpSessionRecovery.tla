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
(* Invariant RecoveryBounded: no caller rebuilds twice.                        *)
(* Invariant OAuthDataPreserved: stored OAuth data survives every state.       *)
(* Invariant SingleFlight: never more than one rebuild in flight.              *)
(* Invariant RebuildNeedsSessioned404: every rebuild follows a request that    *)
(* carried a session id.                                                       *)
(* Modes: all FALSE is the fixed design. RebuildLoop lets a retry that 404s    *)
(* again re-enter recovery (loop). OAuthWipe deletes OAuth data on rebuild.    *)
(* DoubleFlight drops the single-flight gate. UnsessionedRebuild drops the     *)
(* sessioned-404 gate.                                                         *)
(* Expected: base passes. RebuildLoop fails RecoveryBounded, OAuthWipe fails   *)
(* OAuthDataPreserved, DoubleFlight fails SingleFlight, UnsessionedRebuild     *)
(* fails RebuildNeedsSessioned404.                                             *)
(* Results: base passes 318 distinct states (1320 generated, ~2 s).            *)
(* RebuildLoop fails RecoveryBounded (189 states), OAuthWipe fails             *)
(* OAuthDataPreserved (37), DoubleFlight fails SingleFlight (136),             *)
(* UnsessionedRebuild fails RebuildNeedsSessioned404 (29). Each variant run    *)
(* violates exactly the invariant its cfg names; the traces show the right     *)
(* defect (retry loop reaching count 2, oauthData FALSE, flights 2, an         *)
(* unsessioned rebuild on a sessionless connection).                           *)
(* Cost: spec plus cfgs about 40 agent minutes; TLC runs under 10 s total.     *)
(* Simplified: the rebuilt latch is rebuildCount[c] = 0, and one Send models   *)
(* sessioned and sessionless calls; verdicts and state counts are identical.   *)
(* Not modeled: OAuth flows, webview state, request payloads, timeouts, the    *)
(* SSE transport, stdio servers, multiple servers, promise-map internals       *)
(* (single-flight is one shared flight flag).                                  *)

EXTENDS Naturals

CONSTANTS Callers
CONSTANTS RebuildLoop, OAuthWipe, DoubleFlight, UnsessionedRebuild

VARIABLES endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned
vars == <<endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned>>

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

(* Environment: the server may evict the idle session or restart any time,     *)
(* and a redeploy can take the endpoint down or bring it back.                 *)
EvictSession ==
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<endpointUp, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned>>

DeployDown ==
  /\ endpointUp' = FALSE
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned>>

DeployUp ==
  /\ endpointUp' = TRUE
  /\ UNCHANGED <<sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned>>

(* A tool call goes out carrying whatever session id the transport holds.      *)
Send(c) ==
  /\ cstate[c] = "ready"
  /\ cstate' = [cstate EXCEPT ![c] = "sent"]
  /\ carried' = [carried EXCEPT ![c] = csession]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, rebuildCount,
                 flights, oauthData, unsessioned>>

(* Reply: success, a sessioned 404 (expired session), or an unsessioned 404    *)
(* (endpoint missing). A fresh initialize creates the server session.          *)
Reply(c) ==
  /\ cstate[c] = "sent"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF carried[c]
        THEN (IF sessionOnServer THEN "done" ELSE "errored404")
        ELSE (IF endpointUp THEN "done" ELSE "errored404")]
  /\ sessionOnServer' = IF ~carried[c] /\ endpointUp THEN TRUE ELSE sessionOnServer
  /\ UNCHANGED <<endpointUp, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned>>

RecoverEligible(c) == IF UnsessionedRebuild THEN TRUE ELSE carried[c]
FlightGate == IF DoubleFlight THEN TRUE ELSE flights = 0
RebuiltGate(c) == IF RebuildLoop THEN TRUE ELSE rebuildCount[c] = 0

(* The callTool recovery branch: rebuild once, single flight. The counters     *)
(* cap at 2 to keep the state graph finite; the fixed design reaches 1.        *)
Recover(c) ==
  /\ cstate[c] = "errored404"
  /\ RecoverEligible(c)
  /\ RebuiltGate(c)
  /\ FlightGate
  /\ rebuildCount[c] < 2
  /\ flights < 2
  /\ cstate' = [cstate EXCEPT ![c] = "recovering"]
  /\ rebuildCount' = [rebuildCount EXCEPT ![c] = rebuildCount[c] + 1]
  /\ flights' = flights + 1
  /\ unsessioned' = [unsessioned EXCEPT ![c] = ~carried[c]]
  /\ oauthData' = IF OAuthWipe THEN FALSE ELSE oauthData
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried>>

(* A 404 that must not recover surfaces as the tool call error.                *)
Surface(c) ==
  /\ cstate[c] = "errored404"
  /\ ~RecoverEligible(c)
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried,
                 rebuildCount, flights, oauthData, unsessioned>>

(* The shared rebuild completes: fresh initialize succeeded, new session on    *)
(* both sides. Callers that were recovering or waiting on the shared flight    *)
(* retry once.                                                                 *)
Rebuilt ==
  /\ flights > 0
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned>>

(* The rebuild failed (endpoint still down): the recovery promise rejects and  *)
(* every waiting caller surfaces the failure.                                  *)
RebuiltFail ==
  /\ flights > 0
  /\ flights' = 0
  /\ csession' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount,
                 oauthData, unsessioned>>

(* The retry after recovery: success, or a second 404 surfaces (bounded).      *)
Retry(c) ==
  /\ cstate[c] = "retrying"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer
        THEN "done"
        ELSE (IF RebuildLoop THEN "errored404" ELSE "failed")]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried,
                 rebuildCount, flights, oauthData, unsessioned>>

Next ==
  \/ EvictSession \/ DeployDown \/ DeployUp
  \/ \E c \in Callers : Send(c) \/ Reply(c) \/ Recover(c)
                        \/ Surface(c) \/ Retry(c)
  \/ Rebuilt \/ RebuiltFail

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

RecoveryBounded == \A c \in Callers : rebuildCount[c] <= 1
OAuthDataPreserved == oauthData
SingleFlight == flights <= 1
RebuildNeedsSessioned404 == \A c \in Callers : ~unsessioned[c]

====
