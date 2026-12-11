---- MODULE McpSessionRecovery ----
(* Source: McpHub.callTool catches the error from connection.client.request  *)
(* (src/services/mcp/McpHub.ts). Sink: the rebuild sequence deleteConnection *)
(* + connectToServer followed by one retry on the new connection.            *)
(* Failure 1 (issue 2481): after a stateful Streamable HTTP server evicts    *)
(* the session, a tool call gets HTTP 404 and never recovers; a naive fix    *)
(* may also recover forever. Recovery is bounded: one rebuild per call.      *)
(* Failure 2: a recovery path must not delete stored OAuth data (the manual  *)
(* restart does; recovery must not force a new browser login).               *)
(* Failure 3: two calls expiring together must share one rebuild, not race   *)
(* into two.                                                                 *)
(* Failure 4: a 404 on a request without a session id (stateless server or   *)
(* missing endpoint) must not trigger a rebuild.                             *)
(* Failure 5 (PR 2885 r1, thread 4819306800): a fresh initialize cannot      *)
(* succeed while the endpoint is down. The model admitted that false         *)
(* success.                                                                  *)
(* Failure 6 (thread 4819306812): a rebuild that returns while OAuth is      *)
(* still pending leaves a client whose initialize failed. The retry must     *)
(* not dispatch on it; the call surfaces the dedicated recovery error.       *)
(* Failure 7 (thread 4819306817): the webview must not stay on "connecting"  *)
(* once the rebuild left the hub with a live session and no flight.          *)
(* Failure 8 (thread 4819306815): a settings update during the notify wait   *)
(* can remove or replace the captured entry. The rebuild must not complete   *)
(* from a stale entry.                                                       *)
(* Failure 9 (thread 4819306808): a same-named project server added during   *)
(* recovery must not redirect the retry. The retry uses the source captured  *)
(* for the original request.                                                 *)
(* Failure 10 (PR 2885 r1 pre-merge check): a dispose during the rebuild     *)
(* must leave no rebuilt registration behind.                                *)
(* Failure 11 (PR 2885 r3, 4830250382): a request sent on session            *)
(* generation g cannot succeed on a replacement session g' > g. Reply reads  *)
(* the generation the request captured at Send.                              *)
(* Failure 12 (PR 2885 r3, 4830250396): a sessioned 404 that arrives after   *)
(* a dispose has no completion action; the caller can never leave            *)
(* "errored404".                                                             *)
(* Failure 13 (PR 2885 r3, 4830250405): the webview must leave "connecting"  *)
(* after an ordinary rebuild failure too, not only after a success.          *)
(* Failure 14 (PR 2885 r3, 4830250501 Major): a retry must not dispatch on   *)
(* a replacement the user disabled during the rebuild.                       *)
(* Failure 15 (PR 2885 r3, 4830250514): a disable during the recovery wait   *)
(* must land the entry on "disconnected" with a terminal notify, so a later  *)
(* enable can reconnect; it must not leave "connecting" behind.              *)
(* Failure 16 (PR 2885 r3, 4830250525 Major): a recovery failure may only    *)
(* mark the entry the failed attempt owned; a settings-refresh replacement   *)
(* must stay connected.                                                      *)
(* Failure 17 (PR 2885 r4, 4866596400): a 404 for an older generation        *)
(* reuses the replacement another caller rebuilt; it never starts a second   *)
(* rebuild (ReuseRebuilt).                                                   *)
(* Failure 18 (PR 2885 r4, 4866596403): a dispatch is never recorded after   *)
(* a dispose; disposal removes the usable session (Dispose clears            *)
(* sessionOnServer; RetryRefused fails the pending retry without a record).  *)
(* Failure 19 (PR 2885 r4, 4866596435 Major): a retry never dispatches on a  *)
(* replaced configuration: a settings refresh may swap the URL under the     *)
(* same name, and the original arguments must not reach it (reqStale +       *)
(* RebuiltSkipped + RetryRefused).                                           *)
(* The state contract lives in McpSessionRecoverySystem.tla, the             *)
(* environment actions in McpSessionRecoveryEnv.tla, and the caller actions  *)
(* in McpSessionRecoveryCall.tla; this module holds the rebuild completions, *)
(* Next, and the safety invariants. Model-checking settings (sabotage        *)
(* switches, gates, the exploration cap) live in                             *)
(* McpSessionRecoveryMC.tla.                                                 *)
(* Invariant RecoveryBounded: no caller rebuilds twice.                      *)
(* Invariant OAuthDataPreserved: stored OAuth data survives every state.     *)
(* Invariant SingleFlight: never more than one rebuild in flight.            *)
(* Invariant RebuildNeedsSessioned404: every rebuild follows a request that  *)
(* carried a session id.                                                     *)
(* Invariant ServerSessionNeedsEndpoint: a server session exists only while  *)
(* the endpoint is up.                                                       *)
(* Invariant NoDispatchWhileConnecting: the dispatch record and the grant    *)
(* record never agree that a retry dispatched on an OAuth-pending rebuild.   *)
(* Invariant WebviewNotifiedOfFinish: the webview is never left on           *)
(* "connecting" with no flight and no OAuth-pending rebuild (that pending    *)
(* "connecting" is truthful). Checked after success AND ordinary failure.    *)
(* Invariant RebuildFromFreshEntry: no rebuild completes from an entry that  *)
(* settings made stale.                                                      *)
(* Invariant RetryKeepsSource: no retry lands on a source other than the one *)
(* captured for the original request.                                        *)
(* Invariant NoRebuildAfterDispose: no rebuild registers after a dispose.    *)
(* Invariant ReplyNeedsOwnSession: the completion record never says a        *)
(* sessioned request was marked done on a generation other than the one it   *)
(* captured at Send; Reply writes the record on every completion.            *)
(* Invariant NoStuck404AfterDispose: a sessioned 404 after a dispose always  *)
(* has an enabled completion action (SurfaceEligible).                       *)
(* Invariant NoRetryDispatchWhileDisabled: the dispatch record and the       *)
(* entry-state-at-dispatch record never agree on a disabled dispatch.        *)
(* Invariant FailureSparesReplacement: a failure handler never marks the     *)
(* entry disconnected while a live settings replacement owns it.             *)
(* Invariant NoDispatchAfterDispose: no dispatch record carries the          *)
(* after-disposal latch (Failure 18).                                        *)
(* Invariant NoRetryOnReplacedConfig: no dispatch record carries the         *)
(* replaced-configuration latch (Failure 19).                                *)
(* Expected: base passes. Each MC variant cfg fails the invariant it names.  *)
(* Results: base passes 35434 distinct states (re-measured after the         *)
(* cr-dry-run RebuiltSkipped guard relaxation; ~187k generated). Variants    *)
(* fail their named invariant (direct read-back): DisableStuck 1697,         *)
(* DisabledRetry 5805, Dispose404 278, DisposeRebuild 3194, DisposeRetry     *)
(* 3493 (new), DoubleFlight 3499, FailStuck 772, MisdirectedRetry 5720,      *)
(* OAuthWipe 297, PendingRetry 1752, RebuildLoop 9284, ReplacedConfig 3484   *)
(* (new), SparesReplacement 1739, StaleEntry 3192, StaleGen 5771,            *)
(* UnsessionedRebuild 211, UplinkIgnore 772, WebviewStuck 1579. The state    *)
(* count grew from 25470 because the round-4 model tracks reqStale per       *)
(* caller. Two base false alarms were removed while tuning (round 3): the    *)
(* failure-marking latch fired on an earlier legitimate marking after a      *)
(* later settings replacement (the replacement now clears the stale          *)
(* marking), and the disabled-refusal completion ran after a settings        *)
(* replacement had already replaced the entry (it now requires the captured  *)
(* entry to still be usable, like the code's freshness recheck).             *)
(* Cost: spec plus cfgs about 120 agent minutes for the round-4 split; TLC   *)
(* runs seconds per cfg.                                                     *)
(* Simplified: the rebuilt latch is rebuildCount[c] = 0, and one Send models *)
(* sessioned and sessionless calls. Session identity is one counter gen with *)
(* the request-captured reqGen; no per-session records.                      *)
(* Not modeled: OAuth flows, OAuth-pending waits, request payloads,          *)
(* timeouts (the round-4 body finding bounds the recovery wait in code),     *)
(* the SSE transport, stdio servers, promise-map internals (single-flight is *)
(* one shared flight flag), per-entry object identity below the shared-entry *)
(* abstraction (the replacement-live flag stands in for it).                 *)
(* Review ratchet (PR 2885 round 1): covered 1, added 6, gap 0. Covered:     *)
(* OAuth test fidelity (thread 4819306804). Added: 4819306800, 4819306812,   *)
(* 4819306815, 4819306817, 4819306808, Lifecycle pre-merge check.            *)
(* Review ratchet (PR 2885 round 3): covered 1, added 11, gap 1. Covered:    *)
(* 4830250449 (ordered webview statuses - WebviewNotifiedOfFinish already    *)
(* expresses the terminal-notification contract). Added: 4830250371 (dispatch *)
(* + grant records), 4830250382 (ReplyNeedsOwnSession), 4830250396           *)
(* (NoStuck404AfterDispose), 4830250405 (WebviewNotifiedOfFinish strengthened),*)
(* 4830250413 + 4830250422 (sabotage mutants require the real defect state), *)
(* 4830250471 (DisableEntry/RebuiltDisabled), 4830250501 (entryDisabled guard*)
(* + NoRetryDispatchWhileDisabled), 4830250514 (RebuiltDisabled terminal     *)
(* notify), 4830250525 (FailureSparesReplacement), and the outside-diff      *)
(* watcher finding (new spec McpFileWatcherScope). Gap: 4830250486 (OAuth    *)
(* provider close is resource identity below the model's granularity; pinned *)
(* by a unit test instead).                                                  *)
(* Review ratchet (PR 2885 round 4): covered 2, added 6, gap 4. Covered:     *)
(* 4866596425 (disposal placeholder - NoRebuildAfterDispose already states   *)
(* the no-registration-after-dispose contract), 4866596431 (the session id   *)
(* the POST carried is the model's carried flag, captured at Send). Added:   *)
(* 4866596397 (spec split into System/Env/Call subsystem modules at the      *)
(* repository line limit), 4866596400 (ReuseRebuilt), 4866596403             *)
(* (NoDispatchAfterDispose + Dispose clears the usable session),             *)
(* 4866596407 (RebuiltDisabledLeavesConnecting keeps the freshness guard),   *)
(* 4866596435 (NoRetryOnReplacedConfig + reqStale + RebuiltSkipped), and the *)
(* Lifecycle dispose-during-notify check (RebuiltSkipped's disposed branch). *)
(* Gap: 4866596413 (SDK client double fidelity - below model granularity,    *)
(* pinned by a unit test), 4866596418 + Regression Evidence (watcher close   *)
(* object identity - below model granularity, pinned by a unit test), and    *)
(* the body finding on the recovery deadline (timeouts are not modeled;      *)
(* the code bounds the whole recovery wait by the tool-call timeout).        *)

EXTENDS McpSessionRecoveryCall

(* The shared rebuild completes: fresh initialize succeeded, new session on  *)
(* both sides. The endpoint is up, the entry is fresh, enabled, the hub live.*)
(* Callers that were recovering or waiting on the shared flight retry once,  *)
(* and the grant record says the rebuild was not OAuth-pending.              *)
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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, reqGen, entryDisabled, replacementLive, markedDisconnected, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The rebuild failed: the recovery promise rejects and every waiting caller *)
(* surfaces the failure. The webview gets the terminal state. The failure    *)
(* marks the entry disconnected only when the attempt still owns it (no live *)
(* replacement was installed meanwhile; that case is RebuiltSkipped).        *)
RebuiltFail ==
  /\ flights > 0
  /\ entryUsable
  /\ flights' = 0
  /\ csession' = FALSE
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ markedDisconnected' = entryUsable
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "failed"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The rebuild returned while OAuth is still pending: no usable session, no  *)
(* dispatch. The webview truthfully shows the replacement still connecting.   *)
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
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch, gen, reqGen, entryDisabled, replacementLive, markedDisconnected, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The rebuild finds the entry disabled: it closes the expired transport and *)
(* lands the entry on "disconnected" with a terminal notify, so a later      *)
(* enable reconnects. The waiting callers surface the recovery error.        *)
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
                 gen, reqGen, entryDisabled, replacementLive, grantedPending, disabledAtDispatch, doneStaleGen, reqStale, dispatchAfterDispose, dispatchOnReplacedConfig>>

(* The flight ends without a rebuild: settings replaced or removed the entry *)
(* during the notify wait, or the hub was disposed. The recovery promise     *)
(* resolves and the waiting callers reach the dispatch guard, which refuses  *)
(* a disabled entry, a replaced configuration, or a disposed hub (threads    *)
(* 4866596435, 4866596403, plus the disable-then-replace ordering). The      *)
(* entry is left untouched: no failure marking on a live replacement, no     *)
(* rebuild registration. The guard has no entryDisabled conjunct: in the     *)
(* code the freshness skip precedes the disabled branch, so a replaced entry *)
(* completes here even when it is disabled too.                              *)
RebuiltSkipped ==
  /\ flights > 0
  /\ ~entryUsable \/ disposed
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount,
                 oauthData, unsessioned, projectShadow, pinned, pendingDispatch,
                 disposed, entryUsable, misdirected, staleRebuild, rebuiltAfterDispose,
                 gen, reqGen, entryDisabled, replacementLive, markedDisconnected,
                 grantedPending, disabledAtDispatch, doneStaleGen, reqStale,
                 dispatchAfterDispose, dispatchOnReplacedConfig>>

Next ==
  \/ EvictSession \/ DeployDown \/ DeployUp
  \/ AddProjectShadow \/ SettingsInvalidatesEntry \/ Dispose \/ DisableEntry
  \/ \E c \in Callers : Send(c) \/ Reply(c) \/ Recover(c) \/ Surface(c)
                        \/ ReuseRebuilt(c) \/ Retry(c) \/ RetryRefused(c)
  \/ Rebuilt \/ RebuiltFail \/ RebuiltOAuthPending \/ RebuiltDisabled
  \/ RebuiltSkipped

Spec == Init /\ [][Next]_vars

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
NoDispatchAfterDispose == \A c \in Callers : ~dispatchAfterDispose[c]
NoRetryOnReplacedConfig == \A c \in Callers : ~dispatchOnReplacedConfig[c]

====
