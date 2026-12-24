---- MODULE ReadFileConsent ----
\* Source: ReadFileTool receives a native or legacy file request.
\* Sink: Task.ask grants consent; the opened file reaches model content.
\* Failure: a lookup precedes consent, or a read uses a widened scope or
\* stale size captured before the descriptor opens.
\* Invariants: lookup follows consent; scope and size are current at read.
\* Expect: safe passes; each fault exposes a known #3054 failure.
\* Model: target resolution and redirect are oracles, not a path parser.
\* Result: safe 8 states pass; three fault configs fail as expected.
\* Cost: about 5 agent minutes for the first model; replay is pending.
\* Findings: model finds the known order, redirect, and size failures.
\* Gate: direct TLC 2.19 passes; public entry-point replay is pending.
EXTENDS Naturals
CONSTANTS EarlyLookup, AcceptRedirect, UseStaleSize
VARIABLES consent, lookup, redirect, opened, delivered, sizeCurrent
vars == <<consent, lookup, redirect, opened, delivered, sizeCurrent>>

Init == /\ consent = FALSE
        /\ lookup = FALSE
        /\ redirect = FALSE
        /\ opened = FALSE
        /\ delivered = FALSE
        /\ sizeCurrent = TRUE
Approve == /\ ~consent
           /\ consent' = TRUE
           /\ UNCHANGED <<lookup, redirect, opened, delivered, sizeCurrent>>
Lookup == /\ ~lookup
          /\ (consent \/ EarlyLookup)
          /\ lookup' = TRUE
          /\ UNCHANGED <<consent, redirect, opened, delivered, sizeCurrent>>
Redirect == /\ lookup
            /\ ~opened
            /\ redirect' = TRUE
            /\ UNCHANGED <<consent, lookup, opened, delivered, sizeCurrent>>
Open == /\ lookup
        /\ consent
        /\ (~redirect \/ AcceptRedirect)
        /\ ~opened
        /\ opened' = TRUE
        /\ sizeCurrent' = IF UseStaleSize THEN sizeCurrent ELSE TRUE
        /\ UNCHANGED <<consent, lookup, redirect, delivered>>
SizeChange == /\ lookup
              /\ ~opened
              /\ sizeCurrent
              /\ sizeCurrent' = FALSE
              /\ UNCHANGED <<consent, lookup, redirect, opened, delivered>>
Deliver == /\ opened
           /\ ~delivered
           /\ delivered' = TRUE
           /\ UNCHANGED <<consent, lookup, redirect, opened, sizeCurrent>>
Next == Approve \/ Lookup \/ Redirect \/ Open \/ SizeChange \/ Deliver
Spec == Init /\ [][Next]_vars

ConsentBeforeLookup == lookup => consent
NoRedirectRead == opened => ~redirect
CurrentSizeAtDelivery == delivered => sizeCurrent
====
