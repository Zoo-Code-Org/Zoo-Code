---- MODULE McpOAuthRedirectUrl ----
\* Source: StreamableHTTPClientTransport auth() builds the authorization URL from
\* provider.redirectUrl before McpOAuthClientProvider.redirectToAuthorization runs.
\* Sink: McpHub._completeOAuthFlow opens the stored URL with authProvider.openBrowser().
\* Failure: the opened URL carries port 0 when the SDK builds it before listener startup.
\* Invariant: NoBadOpen. The opened URL redirect_uri equals the active listener
\* port and is never 0.
\* Fix rule: redirectToAuthorization starts the listener first, then overrides
\* redirect_uri. The rule covers the first connect and a later 401.
\* Scope: registration and authorization can each start the listener.
\* A listener that dies between the
\* URL store and the open is out of scope; the next flow stores a fresh URL.
\* A strict server that rejects a changed port is out of scope (issue follow-up).
\* Expect: fixed holds. Each missing redirect guard must fail.
\* Result: fixed holds. NoOverride and NoEnsure fail.
\* The second PR #2762 review (#51) removed a cached-registration invariant that was always true.
\* A TypeScript regression covers the cached listener-bind failure.
\* Cost: one agent; reused the redirect model.
\* Review ratchet: PR #2762 supplied findings #13, #36, #39, #43 and #44, added 5.
\* Property test: src/services/mcp/__tests__/mcp-oauth-flow.property.spec.ts.
\* Simplification: OpenBrowser changed only opened and the badOpen latch, and urlStored enabled it.
\* NoBadOpen becomes a state invariant on the stored URL. Expect: fixed holds, both variants fail.
\* Result: fixed holds in 5 states (was 7). NoEnsure and NoOverride fail on NoBadOpen at 3. Cost: one agent.

CONSTANTS FixRedirectUri   \* TRUE when redirectToAuthorization overrides redirect_uri
CONSTANTS EnsureListener   \* TRUE when redirectToAuthorization starts the listener first

VARIABLES listenerPort   \* port of the active callback listener; 0 when none
VARIABLES sdkUrlPort     \* redirect_uri port the SDK wrote into the URL
VARIABLES finalUrlPort   \* redirect_uri port on the URL after redirectToAuthorization
VARIABLES urlStored      \* redirectToAuthorization stored the URL for openBrowser

vars == <<listenerPort, sdkUrlPort, finalUrlPort, urlStored>>

Init ==
    /\ listenerPort = 0
    /\ sdkUrlPort = 0
    /\ finalUrlPort = 0
    /\ urlStored = FALSE

\* Both cached registration and fresh DCR can start the listener.
RegisterClient ==
    /\ listenerPort' = 1
    /\ UNCHANGED <<sdkUrlPort, finalUrlPort, urlStored>>

\* The SDK builds the URL from provider.redirectUrl before the listener starts.
SdkBuildsUrl ==
    /\ sdkUrlPort' = listenerPort
    /\ UNCHANGED <<listenerPort, finalUrlPort, urlStored>>

\* redirectToAuthorization: ensure the listener owns a real port, then set redirect_uri.
Redirect ==
    /\ listenerPort' = IF EnsureListener /\ listenerPort = 0 THEN 1 ELSE listenerPort
    /\ finalUrlPort' = IF FixRedirectUri THEN listenerPort' ELSE sdkUrlPort
    /\ urlStored' = TRUE
    /\ UNCHANGED sdkUrlPort

Next ==
    \/ RegisterClient
    \/ SdkBuildsUrl
    \/ Redirect

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ listenerPort \in {0, 1}
    /\ sdkUrlPort \in {0, 1}
    /\ finalUrlPort \in {0, 1}
    /\ urlStored \in BOOLEAN

\* openBrowser can open the stored URL in any state. That URL carries the active listener port, never 0.
NoBadOpen == urlStored => (finalUrlPort = listenerPort /\ finalUrlPort # 0)

====
