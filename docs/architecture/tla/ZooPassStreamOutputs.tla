---- MODULE ZooPassStreamOutputs ----
EXTENDS Naturals

\* Source: the ZooGatewayHandler.createMessage SDK chunk and its abort signal.
\* Sink: the outputs from successive pulls of the same iterator.
\* Failure: after cancel, a pull yields a later output from the same SDK chunk.
\* Invariant: an aborted iterator delivers no later output.
\* Expectation: a check only at chunk entry misses an abort between outputs.
\* One chunk represents text, two tool fragments, and usage.
\* PR #3212 review ratchet: 0 covered, 1 added, 1 gap.
\* The model does not represent queue error reasons. Provider tests check those reasons.
\* Result and cost: 10 base states, one TLC worker, two configs in about one second.
\* The fault violates NoOutputAfterAbort. All three production boundary tests replay it.

CONSTANT CheckEveryOutput
VARIABLES delivered, aborted, deliveredAfterAbort

Init == delivered = 0 /\ aborted = FALSE /\ deliveredAfterAbort = FALSE

Cancel ==
    /\ ~aborted
    /\ aborted' = TRUE
    /\ UNCHANGED <<delivered, deliveredAfterAbort>>

Pull ==
    /\ delivered < 4
    /\ (~aborted \/ (~CheckEveryOutput /\ delivered > 0))
    /\ delivered' = delivered + 1
    /\ deliveredAfterAbort' = (deliveredAfterAbort \/ aborted)
    /\ UNCHANGED aborted

Next == Cancel \/ Pull
NoOutputAfterAbort == ~deliveredAfterAbort
====
