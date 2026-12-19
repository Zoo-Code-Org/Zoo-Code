---- MODULE McpOAuthDiscovery ----
\* Models discovery validation before cached client reuse and browser sign-in.
\* Source: fetchOAuthAuthServerMetadata, registerClientIfNeeded, and openBrowser.
\* Failure: unvalidated metadata lets a cached client or browser flow proceed.
\* Invariants: BoundClient and BoundBrowser. The two fault configs omit one guard.
\* Cost: Safe passes in 9 states; BrowserWithoutMetadata fails in 7 and ReuseWithoutMetadata in 3.
\* Four outcomes and two actions are modeled; network and SDK state are outside this model.
\* Replay: oauth.spec.ts tests exact issuer and redirect; McpOAuthClientProvider.spec.ts tests both public gates.
\* Review #3044: 1 covered (cached reuse), 2 added (redirect sign-in and exact issuer), 1 gap (SDK redirects).

EXTENDS TLC

CONSTANT Variant

Outcomes == {"exact", "slash-alias", "redirect", "missing"}
Actions == {"reuse", "browser"}
Validated(outcome) == outcome = "exact"

VARIABLES phase, outcome, action, proceeded
vars == <<phase, outcome, action, proceeded>>

Init == phase = "start" /\ outcome = "none" /\ action = "none" /\ proceeded = FALSE

Choose(o, a) ==
    /\ phase = "start"
    /\ o \in Outcomes
    /\ a \in Actions
    /\ phase' = "done"
    /\ outcome' = o
    /\ action' = a
    /\ proceeded' =
        IF a = "reuse" THEN Validated(o) \/ Variant = "ReuseWithoutMetadata"
        ELSE Validated(o) \/ Variant = "BrowserWithoutMetadata"

Next == \E o \in Outcomes, a \in Actions : Choose(o, a)
Spec == Init /\ [][Next]_vars
BoundClient == (action = "reuse" /\ proceeded) => Validated(outcome)
BoundBrowser == (action = "browser" /\ proceeded) => Validated(outcome)
====
