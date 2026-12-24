---- MODULE ReadFileConsent ----
\* Source: ReadFileTool receives a native or legacy file request.
\* Sink: Task.ask grants consent; the opened file reaches model content.
\* Failure: a lookup precedes consent, or a read uses an outside redirect or
\* stale size captured before the descriptor opens.
\* Invariants: lookup follows consent; scope and size are current at read.
\* Expect: safe passes; each fault exposes a known #3054 failure.
\* Model: target resolution and redirect are oracles, not a path parser.
\* Result: safe 8 states pass; three fault configs fail as expected.
\* Cost: about 5 agent minutes for the first model; replay is pending.
\* Findings: review covered the outside redirect. Four findings are gaps:
\* Windows stat data, valid inside links, dead code, and missing code tests.
\* Gate: direct TLC 2.19 passes; public entry-point replay is pending.
EXTENDS Naturals
CONSTANTS EarlyLookup, AcceptRedirect, UseStaleSize
VARIABLES consent, lookup, outsideRedirect, opened, delivered, sizeCurrent
vars == <<consent, lookup, outsideRedirect, opened, delivered, sizeCurrent>>

Init == /\ consent = FALSE
        /\ lookup = FALSE
        /\ outsideRedirect = FALSE
        /\ opened = FALSE
        /\ delivered = FALSE
        /\ sizeCurrent = TRUE
Approve == /\ ~consent
           /\ consent' = TRUE
           /\ UNCHANGED <<lookup, outsideRedirect, opened, delivered, sizeCurrent>>
Lookup == /\ ~lookup
          /\ (consent \/ EarlyLookup)
          /\ lookup' = TRUE
          /\ UNCHANGED <<consent, outsideRedirect, opened, delivered, sizeCurrent>>
RedirectOutside == /\ lookup
            /\ ~opened
            /\ outsideRedirect' = TRUE
            /\ UNCHANGED <<consent, lookup, opened, delivered, sizeCurrent>>
Open == /\ lookup
        /\ consent
        /\ (~outsideRedirect \/ AcceptRedirect)
        /\ ~opened
        /\ opened' = TRUE
        /\ sizeCurrent' = IF UseStaleSize THEN sizeCurrent ELSE TRUE
        /\ UNCHANGED <<consent, lookup, outsideRedirect, delivered>>
SizeChange == /\ lookup
              /\ ~opened
              /\ sizeCurrent
              /\ sizeCurrent' = FALSE
              /\ UNCHANGED <<consent, lookup, outsideRedirect, opened, delivered>>
Deliver == /\ opened
           /\ ~delivered
           /\ delivered' = TRUE
           /\ UNCHANGED <<consent, lookup, outsideRedirect, opened, sizeCurrent>>
Next == Approve \/ Lookup \/ RedirectOutside \/ Open \/ SizeChange \/ Deliver
Spec == Init /\ [][Next]_vars

ConsentBeforeLookup == lookup => consent
NoRedirectRead == opened => ~outsideRedirect
CurrentSizeAtDelivery == delivered => sizeCurrent
====
