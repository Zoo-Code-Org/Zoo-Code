---- MODULE McpOAuthDiscovery ----
\* Models discovery validation before cached reuse, SDK registration, and browser sign-in.
\* Source: fetchOAuthAuthServerMetadata, McpHub transport setup, and openBrowser.
\* Failure: unvalidated metadata or an unbound endpoint lets authorization proceed.
\* Invariants: BoundClient, BoundSdk, and BoundBrowser. Fault configs omit each guard.
\* Cost: Safe passes in 37 states. Each of the four fault configs fails in 3 to 31 states.
\* Four discovery outcomes, three endpoints, and three actions; no network race is modeled.
\* Replay: oauth.spec.ts tests issuer and redirect; provider and hub tests check the public gates.
\* Review #3044: 1 covered (cached reuse), 4 added (redirect sign-in, exact issuer, SDK gate, endpoint gate), 1 gap (real SDK network sequence).

EXTENDS TLC

CONSTANT Variant

Outcomes == {"exact", "slash-alias", "redirect", "missing"}
Endpoints == {"same", "missing", "other"}
Actions == {"reuse", "sdk-register", "browser"}
Validated(outcome) == outcome = "exact"

VARIABLES phase, outcome, endpoint, action, proceeded
vars == <<phase, outcome, endpoint, action, proceeded>>

Init == phase = "start" /\ outcome = "none" /\ endpoint = "none" /\ action = "none" /\ proceeded = FALSE

Choose(o, e, a) ==
    /\ phase = "start"
    /\ o \in Outcomes
    /\ e \in Endpoints
    /\ a \in Actions
    /\ phase' = "done"
    /\ outcome' = o
    /\ endpoint' = e
    /\ action' = a
    /\ proceeded' =
        CASE a = "reuse" -> Validated(o) \/ Variant = "ReuseWithoutMetadata"
          [] a = "sdk-register" -> Validated(o) \/ Variant = "SdkWithoutMetadata"
          [] OTHER -> (Validated(o) \/ Variant = "BrowserWithoutMetadata")
                      /\ (e = "same" \/ Variant = "BrowserWithoutEndpoint")

Next == \E o \in Outcomes, e \in Endpoints, a \in Actions : Choose(o, e, a)
Spec == Init /\ [][Next]_vars
BoundClient == (action = "reuse" /\ proceeded) => Validated(outcome)
BoundSdk == (action = "sdk-register" /\ proceeded) => Validated(outcome)
BoundBrowser == (action = "browser" /\ proceeded) => (Validated(outcome) /\ endpoint = "same")
====
