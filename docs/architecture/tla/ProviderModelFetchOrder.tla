---- MODULE ProviderModelFetchOrder ----
(* Subsystem: the OpenAI-compatible model-list fetch in the webview message
   handler (requestOpenAiModels case).
   Source: each fetch picks the next request id and that id becomes the
   only active one (openAiModelRequestIds in webviewMessageHandler.ts).
   Sink: postMessageToWebview of the openAiModels list.
   Failure (F8, PR 3058 thread r4935827483): a stale-endpoint response
   overwrites the model list after a newer request has started.
   Invariant NoStalePublish: no response from a superseded request
   publishes. The guard is the request-id check at publish time.
   Model: at most two requests. Start picks a fresh id. Complete applies
   the guard; both completion orders are reachable, and the stale one is
   dropped. Handler test: webviewMessageHandler.spec.ts, requestOpenAiModels.
   Sabotage: FetchGuard = FALSE removes the id check; the stale response
   then publishes and violates NoStalePublish.
   Cost: TLC 1.7.4, seconds per run; base cfg 5 distinct states
   (2026-12-16). Unguarded cfg fails NoStalePublish only.
   Ratchet (round 3, PR 3058): added for thread r4949198951; the pending-
   response test assertion is thread r4949198976.
*)
EXTENDS Naturals
CONSTANTS MaxRequests, FetchGuard
VARIABLES started, activeId, published, staleApplied
vars == <<started, activeId, published, staleApplied>>

Init == started = 0 /\ activeId = 0 /\ published = FALSE /\ staleApplied = FALSE

(* A new fetch starts: its id becomes the only active one. *)
Start == /\ started < MaxRequests
         /\ started' = started + 1
         /\ activeId' = started + 1
         /\ UNCHANGED <<published, staleApplied>>

(* A response arrives. The guard drops a superseded request's result. *)
Complete(req) == /\ req \in 1..started
                 /\ IF FetchGuard /\ req # activeId
                    THEN UNCHANGED <<published, staleApplied>>
                    ELSE /\ published' = TRUE
                         /\ staleApplied' = (staleApplied \/ req # activeId)
                 /\ UNCHANGED <<started, activeId>>

Next == Start \/ \E req \in 1..MaxRequests: Complete(req)

TypeOK == /\ started \in 0..MaxRequests
          /\ activeId \in 0..MaxRequests
          /\ published \in BOOLEAN
          /\ staleApplied \in BOOLEAN

NoStalePublish == ~staleApplied

Spec == Init /\ [][Next]_vars
====
