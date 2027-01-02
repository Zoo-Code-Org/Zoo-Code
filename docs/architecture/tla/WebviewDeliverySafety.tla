\* Source: hydrateWebviewTranscript and postClineMessagesSync. Sink: the retry flag.
\* A failed launch must not unlock deltas. A deferred ask must reach the renderer.
\* A transcript sync omits settings. A settings change still needs the deferred state post.
\* One launch and one deferred update. Renderer identity and transport are inputs.
\* PR #2749 review 6452906388: added recovery during the pending post.
\* TLC passed eight states. All three fault controls broke the expected invariant.
\* Review coverage: one new recovery case, two existing launch guards, one IO gap.
\* Tests exercise renderer replacement. TLC checks the delivery rules.
---- MODULE WebviewDeliverySafety ----
CONSTANT FinishHydration(_), CatchUp(_), AcceptRecovery(_, _)
VARIABLES phase, delivered, accepted, deferred, caughtUp, recovered
vars == <<phase, delivered, accepted, deferred, caughtUp, recovered>>
Init == /\ phase = "start" /\ delivered = FALSE /\ accepted = FALSE
        /\ deferred = FALSE /\ caughtUp = FALSE /\ recovered = FALSE
Post == /\ phase = "start" /\ delivered' \in BOOLEAN
        /\ phase' = "posted" /\ accepted' = FinishHydration(delivered')
        /\ caughtUp' = (delivered' /\ CatchUp(deferred))
        /\ UNCHANGED <<deferred, recovered>>
Defer == /\ phase = "start" /\ ~deferred /\ deferred' = TRUE
         /\ UNCHANGED <<phase, delivered, accepted, caughtUp, recovered>>
Sync == /\ phase = "posted" /\ delivered /\ deferred /\ recovered' \in BOOLEAN
        /\ phase' = "settingsOnly" /\ accepted' = AcceptRecovery(delivered, recovered')
        /\ UNCHANGED <<delivered, deferred, caughtUp>>
Next == Defer \/ Post \/ Sync
Spec == Init /\ [][Next]_vars
DeliveryRequired == phase = "posted" => (accepted = delivered)
PostDeferredUpdate == phase = "posted" /\ delivered /\ deferred => caughtUp
HonorRecovery == phase = "settingsOnly" => (accepted = recovered)
====
