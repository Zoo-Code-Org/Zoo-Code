---- MODULE McpSessionRecoveryCall ----
(* Caller actions for the MCP session-recovery model: the tool call, its     *)
(* reply, the recovery entry, the late-404 reuse, and the retry dispatch.    *)
(* EXTENDS the environment module; McpSessionRecovery.tla adds the rebuild   *)
(* completions, Next, and the safety invariants.                             *)
EXTENDS McpSessionRecoveryEnv

(* Boundaries the MC module overrides to inject one defect at a time.        *)
RecoverEligible(c) == carried[c]
FlightGate == flights = 0
RebuiltGate(c) == rebuildCount[c] = 0
OAuthKeep == oauthData
(* A 404 caller after a dispose, an ineligible caller, or a stale entry can  *)
(* always surface; a live hub keeps recovery for an eligible caller.         *)
SurfaceEligible(c) == disposed \/ ~RecoverEligible(c) \/ ~entryUsable

(* A tool call goes out carrying whatever session id the transport holds and *)
(* the configuration of the entry it looked up (reqStale reset to current).  *)
Send(c) ==
  /\ cstate[c] = "ready"
  /\ cstate' = [cstate EXCEPT ![c] = "sent"]
  /\ carried' = [carried EXCEPT ![c] = csession]
  /\ pinned' = [pinned EXCEPT ![c] = IF projectShadow THEN "project" ELSE "global"]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ reqStale' = [reqStale EXCEPT ![c] = FALSE]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pendingResult, pendingDispatch,
                 disposed, entryUsable, webviewConnecting, misdirected,
                 staleRebuild, rebuiltAfterDispose, gen, entryDisabled, replacementLive,
                 markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* Reply: success, a sessioned 404 (expired session), or an unsessioned 404  *)
(* (endpoint missing). A fresh initialize creates the server session. A      *)
(* sessioned request succeeds only on the session generation it captured.    *)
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
                 markedDisconnected, grantedPending, disabledAtDispatch, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The callTool recovery branch: rebuild once, single flight. The registry   *)
(* entry is still present, and a disposed hub starts no rebuild.             *)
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
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* A 404 that must not recover surfaces as the tool call error.              *)
Surface(c) ==
  /\ cstate[c] = "errored404"
  /\ SurfaceEligible(c)
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* A 404 for an older generation arrives after another caller finished the   *)
(* rebuild: the caller skips recovery and retries on the live replacement    *)
(* without a second rebuild (thread 4866596400; the code re-checks the hub   *)
(* after the shared recovery window). A stale or disabled entry, or a        *)
(* disposed hub, refuses via RetryRefused.                                   *)
ReuseRebuilt(c) ==
  /\ cstate[c] = "errored404"
  /\ carried[c]
  /\ reqGen[c] < gen
  /\ sessionOnServer
  /\ flights = 0
  /\ ~entryDisabled
  /\ ~disposed
  /\ cstate' = [cstate EXCEPT ![c] = "retrying"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The retry after recovery: dispatch on an enabled replacement only, and    *)
(* only while the entry still owns the configuration the request captured.   *)
(* A disposed hub never dispatches (thread 4866596403). The dispatch record  *)
(* and the entry state at dispatch are written here.                         *)
Retry(c) ==
  /\ cstate[c] = "retrying"
  /\ ~entryDisabled
  /\ ~reqStale[c]
  /\ ~disposed
  /\ pendingDispatch' = [pendingDispatch EXCEPT ![c] = TRUE]
  /\ disabledAtDispatch' = [disabledAtDispatch EXCEPT ![c] = FALSE]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ cstate' = [cstate EXCEPT ![c] = IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, entryDisabled,
                 replacementLive, markedDisconnected, grantedPending, doneStaleGen,
                 reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The dispatch guard refuses: a disabled replacement, a replaced            *)
(* configuration, or a disposed hub. No dispatch record is written; the call *)
(* surfaces the recovery error.                                              *)
RetryRefused(c) ==
  /\ cstate[c] = "retrying"
  /\ entryDisabled \/ reqStale[c] \/ disposed
  /\ cstate' = [cstate EXCEPT ![c] = "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, pendingDispatch, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, grantedPending,
                 disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

====
