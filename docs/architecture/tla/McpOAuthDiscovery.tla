---- MODULE McpOAuthDiscovery ----
\* Models cached token reuse, SDK registration, and browser sign-in.
\* Source: fetchOAuthAuthServerMetadata, McpHub transport setup, and openBrowser.
\* Failure: missing tokens, a second SDK issuer, or a stale 401 lets authorization proceed.
\* Invariants: BoundClient, TokenAvailable, SavedRecovery, BoundSdk, BoundBrowser, Retry401, and NoHeaderLeak.
\* Cost: Safe passes in 801 states. Nine fault configs fail in 2 to 682 states.
\* Expected before this fix: a skipped-discovery 401 cannot reach validated discovery.
\* Expected before this fix: SDK registration can use another issuer after local discovery.
\* SDK discovery and a skipped-discovery 401 are checked as source-to-sink decisions.
\* Replay: McpOAuthSdkBoundary.spec.ts uses SDK 1.32.2; provider and hub tests check the gates.
\* Review #3044: 1 covered (SDK authority), 4 added (cached token, safe endpoint, header origin, saved recovery), 1 gap (full retry order).

EXTENDS TLC

CONSTANT Variant

Outcomes == {"exact", "slash-alias", "redirect", "missing", "skipped-401"}
Endpoints == {"same", "other-safe", "missing", "unsafe"}
Actions == {"reuse", "sdk-register", "browser", "retry", "saved-retry"}
SdkIssuers == {"same", "other"}
RequestOrigins == {"mcp", "authorization"}
Validated(outcome) == outcome = "exact"
SafeEndpoint(endpoint) == endpoint = "same" \/ endpoint = "other-safe"

VARIABLES phase, outcome, endpoint, sdkIssuer, cachedToken, requestOrigin, headerSent, action, proceeded
vars == <<phase, outcome, endpoint, sdkIssuer, cachedToken, requestOrigin, headerSent, action, proceeded>>

Init == phase = "start" /\ outcome = "none" /\ endpoint = "none" /\ sdkIssuer = "none" /\ cachedToken = FALSE /\ requestOrigin = "none" /\ headerSent = FALSE /\ action = "none" /\ proceeded = FALSE

Choose(o, e, s, t, r, a) ==
    /\ phase = "start"
    /\ o \in Outcomes
    /\ e \in Endpoints
    /\ s \in SdkIssuers
    /\ t \in BOOLEAN
    /\ r \in RequestOrigins
    /\ a \in Actions
    /\ phase' = "done"
    /\ outcome' = o
    /\ endpoint' = e
    /\ sdkIssuer' = s
    /\ cachedToken' = t
    /\ requestOrigin' = r
    /\ headerSent' = (a = "sdk-register" /\ (r = "mcp" \/ Variant = "HeaderLeak"))
    /\ action' = a
    /\ proceeded' =
        CASE a = "reuse" -> (t /\ Variant # "DroppedToken") \/ Variant = "ReuseWithoutToken"
          [] a = "sdk-register" -> (Validated(o) \/ Variant = "SdkWithoutMetadata")
                                   /\ (s = "same" \/ Variant = "SdkOtherIssuer")
          [] a = "retry" -> o = "skipped-401" /\ Variant # "Missed401"
          [] a = "saved-retry" -> t /\ Variant # "DroppedRecovery"
          [] OTHER -> (Validated(o) \/ Variant = "BrowserWithoutMetadata")
                      /\ (SafeEndpoint(e) \/ Variant = "BrowserWithoutEndpoint")

Next == \E o \in Outcomes, e \in Endpoints, s \in SdkIssuers, t \in BOOLEAN, r \in RequestOrigins, a \in Actions : Choose(o, e, s, t, r, a)
Spec == Init /\ [][Next]_vars
BoundClient == (action = "reuse" /\ proceeded) => cachedToken
TokenAvailable == (action = "reuse" /\ cachedToken) => proceeded
SavedRecovery == (action = "saved-retry" /\ cachedToken) => proceeded
BoundSdk == (action = "sdk-register" /\ proceeded) => (Validated(outcome) /\ sdkIssuer = "same")
BoundBrowser == (action = "browser" /\ proceeded) => (Validated(outcome) /\ SafeEndpoint(endpoint))
Retry401 == (action = "retry" /\ outcome = "skipped-401") => proceeded
NoHeaderLeak == (action = "sdk-register" /\ requestOrigin = "authorization") => ~headerSent
====
