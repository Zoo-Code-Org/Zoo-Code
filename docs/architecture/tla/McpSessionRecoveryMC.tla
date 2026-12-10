---- MODULE McpSessionRecoveryMC ----
\* Model-checking settings for McpSessionRecovery: the sabotage variants and
\* the exploration cap. The contract stays in McpSessionRecovery.
EXTENDS McpSessionRecovery

\* Exploration cap: keeps the loop sabotage's state graph finite. Every cfg
\* passes it as a CONSTRAINT; the fixed design never reaches it.
Bounded == /\ \A c \in Callers : rebuildCount[c] <= 2
           /\ flights <= 2
           /\ gen <= 4

\* Gate sabotage: a guard is removed (one cfg per removed guard).
GateOpen(c) == TRUE
FlightOpen == TRUE

\* Sabotage: recovery deletes the stored OAuth data.
OAuthDeleted == FALSE

\* Sabotage: a retry that 404s again re-enters recovery (loop).
RetryLooping(c) ==
  /\ cstate[c] = "retrying"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer THEN "done" ELSE "errored404"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned, pendingResult, disposed, entryUsable, webviewConnecting, misdirected, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: Rebuilt ignores the endpoint (the pre-fix model behavior).
RebuiltUplinkIgnored ==
  /\ flights > 0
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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the retry dispatches on the OAuth-pending replacement. The mutant
\* writes only the grant record; the dispatch record comes from the base Retry.
RebuiltOAuthPendingDispatch ==
  /\ flights > 0
  /\ entryUsable
  /\ ~disposed
  /\ csession' = FALSE
  /\ sessionOnServer' = FALSE
  /\ flights' = 0
  /\ pendingResult' = TRUE
  /\ grantedPending' = [cl \in Callers |->
      IF cstate[cl] \in {"recovering", "errored404"} THEN TRUE ELSE grantedPending[cl]]
  /\ webviewConnecting' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned,
                 projectShadow, pinned, misdirected, disposed, entryUsable,
                 staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen,
                 entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the rebuild completes without the terminal webview notification.
RebuiltNoFinalNotify ==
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
  /\ webviewConnecting' = TRUE
  /\ grantedPending' = [cl \in Callers |->
      IF cstate[cl] = "recovering" \/ (cstate[cl] = "errored404" /\ carried[cl])
      THEN FALSE ELSE grantedPending[cl]]
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the freshness recheck is gone; the rebuild runs from a stale
\* entry. The leak is recorded only when the entry is really stale, so a
\* fresh completion passes and a post-invalidation completion fails.
RebuiltStaleEntry ==
  /\ flights > 0
  /\ endpointUp
  /\ ~entryDisabled
  /\ ~disposed
  /\ staleRebuild' = ~entryUsable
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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, rebuiltAfterDispose, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the retry lookup resolves by name (project servers win).
RetryNameLookup(c) ==
  /\ cstate[c] = "retrying"
  /\ misdirected' = [misdirected EXCEPT ![c] = projectShadow /\ pinned[c] = "global"]
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned, pendingResult, disposed, entryUsable, webviewConnecting, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: registration still happens after a dispose. The leak is recorded
\* only when the hub really is disposed, so a live registration passes.
RebuiltAfterDispose ==
  /\ flights > 0
  /\ endpointUp
  /\ entryUsable
  /\ ~entryDisabled
  /\ rebuiltAfterDispose' = disposed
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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: Reply is generation-blind (the pre-fix model behavior): a
\* sessioned request succeeds on any live session, even a replacement.
ReplyStaleGen(c) ==
  /\ cstate[c] = "sent"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF carried[c]
        THEN (IF sessionOnServer THEN "done" ELSE "errored404")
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

\* Sabotage: the retry dispatch guard ignores the disabled flag (the pre-fix
\* behavior). The dispatch still records the entry state it dispatched on.
RetryIgnoresDisabled(c) ==
  /\ cstate[c] = "retrying"
  /\ pendingDispatch' = [pendingDispatch EXCEPT ![c] = TRUE]
  /\ disabledAtDispatch' = [disabledAtDispatch EXCEPT ![c] = entryDisabled]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ cstate' = [cstate EXCEPT ![c] = IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, entryDisabled,
                 replacementLive, markedDisconnected, grantedPending, doneStaleGen,
                 reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: Surface keeps the pre-fix guard and ignores the dispose.
SurfaceIgnoresDispose(c) == ~RecoverEligible(c) \/ ~entryUsable

\* Sabotage: the failure completion omits the terminal webview notification
\* (the webview stays on "connecting" after an ordinary failure).
RebuiltFailNoNotify ==
  /\ flights > 0
  /\ flights' = 0
  /\ csession' = FALSE
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = TRUE
  /\ markedDisconnected' = entryUsable
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the disabled-entry refusal leaves the webview on "connecting"
\* and the entry unmarked (the pre-fix early return). The freshness guard
\* stays: a replaced entry never takes this branch (thread 4866596407).
RebuiltDisabledLeavesConnecting ==
  /\ flights > 0
  /\ entryUsable
  /\ entryDisabled
  /\ flights' = 0
  /\ webviewConnecting' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 oauthData, unsessioned, projectShadow, pinned, pendingResult, pendingDispatch,
                 disposed, entryUsable, misdirected, staleRebuild, rebuiltAfterDispose,
                 gen, reqGen, entryDisabled, replacementLive, markedDisconnected,
                 grantedPending, disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the failure handler marks the current entry unconditionally (the
\* pre-fix blind findConnection lookup), so a live replacement is marked.
RebuiltFailUnowned ==
  /\ flights > 0
  /\ flights' = 0
  /\ csession' = FALSE
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ markedDisconnected' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

\* Sabotage: the retry dispatches after a dispose (the pre-fix guard set).
\* The latch records the disposal, so the named invariant fails on the exact
\* trace (thread 4866596403).
RetryDispatchesAfterDispose(c) ==
  /\ cstate[c] = "retrying"
  /\ pendingDispatch' = [pendingDispatch EXCEPT ![c] = TRUE]
  /\ disabledAtDispatch' = [disabledAtDispatch EXCEPT ![c] = FALSE]
  /\ dispatchAfterDispose' = [dispatchAfterDispose EXCEPT ![c] = disposed]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ cstate' = [cstate EXCEPT ![c] = IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, entryDisabled,
                 replacementLive, markedDisconnected, grantedPending, doneStaleGen,
                 reqStale, dispatchOnReplacedConfig>>

\* Sabotage: the retry dispatches on a replaced configuration (the pre-fix
\* guard set). The latch records the staleness, so the named invariant fails
\* on the exact trace (thread 4866596435).
RetryOnReplacedConfigDispatch(c) ==
  /\ cstate[c] = "retrying"
  /\ pendingDispatch' = [pendingDispatch EXCEPT ![c] = TRUE]
  /\ disabledAtDispatch' = [disabledAtDispatch EXCEPT ![c] = FALSE]
  /\ dispatchOnReplacedConfig' = [dispatchOnReplacedConfig EXCEPT ![c] = reqStale[c]]
  /\ reqGen' = [reqGen EXCEPT ![c] = gen]
  /\ cstate' = [cstate EXCEPT ![c] = IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 flights, oauthData, unsessioned, projectShadow, pinned,
                 pendingResult, disposed, entryUsable, webviewConnecting,
                 misdirected, staleRebuild, rebuiltAfterDispose, gen, entryDisabled,
                 replacementLive, markedDisconnected, grantedPending, doneStaleGen,
                 reqStale, dispatchAfterDispose>>

====
