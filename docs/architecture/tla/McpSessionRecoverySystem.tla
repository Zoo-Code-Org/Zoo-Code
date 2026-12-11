---- MODULE McpSessionRecoverySystem ----
(* State contract for the MCP session-recovery model. Source:                *)
(* McpHub.callTool (src/services/mcp/McpHub.ts). Sink: the rebuild sequence  *)
(* deleteConnection + connectToServer plus one retry on the new connection.  *)
(* This module holds the variables, the initial state, and the type          *)
(* invariant. McpSessionRecoveryEnv.tla holds the environment actions,       *)
(* McpSessionRecoveryCall.tla the caller actions, and McpSessionRecovery.tla *)
(* the rebuild completions, Next, and the safety invariants.                 *)
EXTENDS Naturals

CONSTANTS Callers

VARIABLES endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned,
          projectShadow, pinned, pendingResult, pendingDispatch, disposed,
          entryUsable, webviewConnecting, misdirected, staleRebuild,
          rebuiltAfterDispose, gen, reqGen, entryDisabled, replacementLive,
          markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen,
          reqStale, dispatchAfterDispose, dispatchOnReplacedConfig
vars == <<endpointUp, sessionOnServer, csession, cstate, carried,
          rebuildCount, flights, oauthData, unsessioned, projectShadow,
          pinned, pendingResult, pendingDispatch, disposed, entryUsable,
          webviewConnecting, misdirected, staleRebuild, rebuiltAfterDispose,
          gen, reqGen, entryDisabled, replacementLive, markedDisconnected,
          grantedPending, disabledAtDispatch, doneStaleGen,
          reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

CallerStates == {"ready", "sent", "errored404", "recovering", "retrying", "done", "failed"}

(* reqStale[c]: settings replaced the entry after c captured the server      *)
(* configuration at Send. dispatchAfterDispose[c] /                          *)
(* dispatchOnReplacedConfig[c]: history latches a mutant writes when a       *)
(* dispatch happens after disposal or on a replaced configuration.           *)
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
  /\ reqStale = [c \in Callers |-> FALSE]
  /\ dispatchAfterDispose = [c \in Callers |-> FALSE]
  /\ dispatchOnReplacedConfig = [c \in Callers |-> FALSE]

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
  /\ reqStale \in [Callers -> BOOLEAN]
  /\ dispatchAfterDispose \in [Callers -> BOOLEAN]
  /\ dispatchOnReplacedConfig \in [Callers -> BOOLEAN]

====
