----------------------------- MODULE ZooPass -----------------------------
\* Sources are provider selection and model settings. ZooGatewayHandler sends requests.
\* Review 6427711239 adds a separate fault for selecting the other provider model.
\* Startup and sign-in skip a profile write when routing and credentials already match.
\* Expect a shared route or model setting to fail provider isolation.
\* Model requests must use the selected provider's endpoint and model setting.
\* Review ratchet for PR 3130: 4 covered, 16 added, 2 gaps.
\* Fixed run: 1034 states. Each of 17 fault configs failed as expected.
\* TLC cost: about 10 seconds for the full gate. The model found no new issue.
\* Focused tests replay the review cases at the request, profile and UI entry points.
\* TLC checks bounded choices and action order. Tests check the code and the SDK.
CONSTANT implementation
VARIABLES request, session, inFlight, active, model, cleanup

Init ==
    /\ request = <<"none", "none", "none", "none">>
    /\ session = "old-token"
    /\ inFlight = "none"
    /\ active = "pass"
    /\ model = "old-model"
    /\ cleanup = <<"none", "none">>

BeginRequest ==
    /\ inFlight = "none"
    /\ session # "none"
    /\ inFlight' = IF implementation = "send" THEN "old-token" ELSE session
    /\ request' = <<"credential", session, inFlight', "none">>
    /\ UNCHANGED <<session, active, model, cleanup>>

SignIn ==
    /\ session # "new-token"
    /\ session' = "new-token"
    /\ UNCHANGED <<request, inFlight, active, model, cleanup>>

RejectRequest ==
    /\ inFlight # "none"
    /\ session' = IF inFlight = session \/ implementation = "late401"
                   THEN "none" ELSE session
    /\ inFlight' = "none"
    /\ request' = <<"reject", session, inFlight, session'>>
    /\ UNCHANGED <<active, model, cleanup>>

StartCleanup ==
    /\ cleanup[1] = "none"
    /\ cleanup' = <<active, model>>
    /\ UNCHANGED <<request, session, inFlight, active, model>>

SelectGateway ==
    /\ active = "pass"
    /\ active' = "gateway"
    /\ UNCHANGED <<request, session, inFlight, model, cleanup>>

EditModel ==
    /\ model = "old-model"
    /\ model' = "new-model"
    /\ UNCHANGED <<request, session, inFlight, active, cleanup>>

FinishCleanup ==
    /\ cleanup[1] # "none"
    /\ active' = IF implementation = "signOut" THEN cleanup[1] ELSE active
    /\ model' = IF implementation = "signOut" THEN cleanup[2] ELSE model
    /\ cleanup' = <<"none", "none">>
    /\ request' = <<"cleanup", <<active, model>>, <<active', model'>>, "none">>
    /\ UNCHANGED <<session, inFlight>>

ModelSettings == [gateway |-> "gateway-model", pass |-> "pass-model"]

Send(provider) ==
    /\ request[1] = "none"
    /\ LET modelProvider == IF implementation = "wrongModel" /\ provider = "pass" THEN "gateway" ELSE provider IN
       request' = <<"sendRequest", provider,
                    IF implementation = "shared" THEN "gateway" ELSE provider,
                    ModelSettings[modelProvider]>>
    /\ UNCHANGED <<session, inFlight, active, model, cleanup>>

\* PR 3130 review threads are identified by their GitHub discussion IDs.
\* 4990376808: handleZooCodeCallback preserves a profile using the seed name.
\* Review 6427166175: sign-out preserves the latest settings and selection.
\* Review 6427166175 and 4990707421: send and 401 handling use the request session.
\* 4990706420: ZooPassHandler excludes headers from another provider.
\* 4990707444: RouterProvider makes one live catalog lookup on a miss.
\* 4990376814: Task requires manual retry for subscription errors.
\* 4990579054: ApiOptions preserves organization validation.
\* 4990579060: ZooPass model initialization does not mark settings as edited.
\* 4990579061 and 4990707462: sign-in sync updates the picker query.
\* 4990376817 is covered by provider model isolation. 4990376822 extends cleanup.
\* 4990707478: surfaceGatewayApiError sends the subscription action to the Pass dashboard.
\* 4990719600 and follow-up: pin Gateway first and place Pass last.
\* Review 6427166175 adds a statusless stream error, missing-model fallback and pill tint.
\* The catalog rule covers both sign-in triggers and separate provider catalogs.
\* Gap: an older extension can rewrite Zoo Pass profiles. This code cannot guard its writes.
\* Gap: the live service tool-continuation contract needs a signed-in service test.
Inputs == [
    seed       |-> {"occupied", "available"},
    headers    |-> {"foreign", "empty"},
    lookup     |-> {"live", "cached"},
    retry      |-> {"subscription", "transient"},
    validation |-> {"allowed", "excluded"},
    dirty      |-> {"automatic", "manual"},
    catalog    |-> {"signed-in", "signed-out"},
    order      |-> {"both", "pass-only"},
    notice     |-> {"subscription", "stream-subscription", "credits"},
    routing    |-> {"current", "stale", "legacy-token"},
    fallback   |-> {"unset", "unavailable", "available"},
    pill       |-> {"pass", "gateway"}
]

Decision(check, input) ==
    LET fault == implementation = check IN
    CASE check = "seed"       -> IF input = "available" \/ fault THEN "seed" ELSE "keep"
      [] check = "headers"    -> IF input = "foreign" /\ fault THEN "forward" ELSE "omit"
      [] check = "lookup"     -> IF input = "cached" \/ fault THEN "two" ELSE "one"
      [] check = "retry"      -> IF input = "subscription" /\ ~fault THEN "manual" ELSE "automatic"
      [] check = "validation" -> IF input = "excluded" /\ ~fault THEN "blocked" ELSE "accepted"
      [] check = "dirty"      -> IF input = "manual" \/ fault THEN "edited" ELSE "clean"
      [] check = "catalog"    -> IF input = "signed-in" /\ ~fault THEN "pass-models" ELSE "empty"
      [] check = "order"      -> IF input = "both" THEN
                                IF fault THEN <<"gateway", "pass", "other">>
                                ELSE <<"gateway", "other", "pass">>
                             ELSE <<"other", "pass">>
      [] check = "notice"     -> IF input # "credits" /\ ~(fault /\ input = "stream-subscription")
                                THEN "zoo-pass" ELSE "credits"
      [] check = "routing"    -> IF input = "current" /\ ~fault THEN "keep" ELSE "write"
      [] check = "fallback"   -> IF input = "available" \/ fault THEN "configured" ELSE "default"
      [] check = "pill"       -> IF input = "pass" /\ ~fault THEN "volt" ELSE "neutral"

Observe(check, input) ==
    /\ request[1] = "none"
    /\ request' = <<check, input, Decision(check, input), "none">>
    /\ UNCHANGED <<session, inFlight, active, model, cleanup>>

Next == (\E provider \in {"gateway", "pass"} : Send(provider))
        \/ (\E check \in DOMAIN Inputs : \E input \in Inputs[check] : Observe(check, input))
        \/ BeginRequest \/ SignIn \/ RejectRequest
        \/ StartCleanup \/ SelectGateway \/ EditModel \/ FinishCleanup

ProviderIsolation ==
    CASE request[1] = "none" -> TRUE
      [] request[1] = "sendRequest" -> request[2] = request[3] /\ ModelSettings[request[2]] = request[4]
      [] request[1] = "credential" -> request[2] = request[3]
      [] request[1] = "reject" -> request[2] # request[3] => request[4] = request[2]
      [] request[1] = "cleanup" -> request[2] = request[3]
      [] request[1] = "seed" -> (request[2] = "occupied") = (request[3] = "keep")
      [] request[1] = "headers" -> request[3] = "omit"
      [] request[1] = "lookup" -> (request[2] = "live") = (request[3] = "one")
      [] request[1] = "retry" -> (request[2] = "subscription") = (request[3] = "manual")
      [] request[1] = "validation" -> (request[2] = "excluded") = (request[3] = "blocked")
      [] request[1] = "dirty" -> (request[2] = "manual") = (request[3] = "edited")
      [] request[1] = "catalog" -> (request[2] = "signed-in") = (request[3] = "pass-models")
      [] request[1] = "order" ->
          /\ (request[2] = "both") => request[3][1] = "gateway"
          /\ request[3][IF request[2] = "both" THEN 3 ELSE 2] = "pass"
      [] request[1] = "notice" -> (request[2] # "credits") = (request[3] = "zoo-pass")
      [] request[1] = "routing" -> (request[2] = "current") = (request[3] = "keep")
      [] request[1] = "fallback" -> (request[2] = "available") = (request[3] = "configured")
      [] request[1] = "pill" -> (request[2] = "pass") = (request[3] = "volt")

=============================================================================
