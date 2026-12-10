---- MODULE McpSessionRecoveryEnv ----
(* Environment actions for the MCP session-recovery model: the server, the   *)
(* endpoint, settings, dispose, and the disable toggle. EXTENDS the state    *)
(* contract in McpSessionRecoverySystem; McpSessionRecoveryCall.tla adds the *)
(* caller actions on top.                                                    *)
EXTENDS McpSessionRecoverySystem

(* Environment: the server may evict the idle session or restart any time,   *)
(* and a redeploy can take the endpoint down or bring it back.               *)
EvictSession ==
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<endpointUp, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

DeployDown ==
  /\ endpointUp' = FALSE
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<csession, cstate, carried, rebuildCount, flights,
                 oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

DeployUp ==
  /\ endpointUp' = TRUE
  /\ UNCHANGED <<sessionOnServer, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* updateServerConnections admits a same-named project server at any time.  *)
AddProjectShadow ==
  /\ ~projectShadow
  /\ projectShadow' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* A settings update replaces the captured entry with a live one and makes   *)
(* the captured reference stale. The replacement carries no failure marking: *)
(* an earlier failure marked the old entry, not this one. Every request      *)
(* already in flight now targets a replaced configuration (reqStale).        *)
SettingsInvalidatesEntry ==
  /\ entryUsable
  /\ entryUsable' = FALSE
  /\ replacementLive' = TRUE
  /\ markedDisconnected' = FALSE
  /\ reqStale' = [c \in Callers |-> TRUE]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, disposed, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, grantedPending, disabledAtDispatch, doneStaleGen,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* McpHub.dispose() during a rebuild. Disposal closes every transport, so    *)
(* the usable session is gone afterwards (thread 4866596403).                *)
Dispose ==
  /\ ~disposed
  /\ disposed' = TRUE
  /\ sessionOnServer' = FALSE
  /\ UNCHANGED <<endpointUp, csession, cstate, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow,
                 pinned, pendingResult, pendingDispatch, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The user disables the server while it is registered (toggleServerDisabled *)
(* keeps the entry and only tears down below "connected").                   *)
DisableEntry ==
  /\ ~entryDisabled
  /\ entryUsable
  /\ entryDisabled' = TRUE
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, cstate, carried,
                 rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 replacementLive, markedDisconnected, grantedPending, disabledAtDispatch,
                 doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

====
