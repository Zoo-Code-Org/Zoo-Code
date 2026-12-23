---------------------- MODULE ProviderRevisionRead ----------------------
EXTENDS TLC
(***************************************************************************
Source: readProviderRevision sees ENOENT during a peer's file replacement.
Sink: the returned absent or loaded revision status.
Failure: an empty recovery scan hides a revision that a peer has committed.
Expected: a second read observes the peer commit before returning absent.
TLC: 5 states; skip-read fault fails at 5 states. Review #3095: added one read-race contract.
The committed metadata is valid. Schema parsing and OS errors are separate oracles.
Cost: one finite read model and a real-file race replay; no new model finding.
Review ratchet #3095: covered 0, added 1, gap 0.
***************************************************************************)
CONSTANT Fault
VARIABLES exists, phase, result
vars == <<exists, phase, result>>
Init == /\ exists = FALSE /\ phase = "ready" /\ result = "pending"
Miss == /\ phase = "ready" /\ phase' = "missed" /\ UNCHANGED <<exists, result>>
CommitPeer == /\ phase = "missed" /\ ~exists /\ exists' = TRUE /\ UNCHANGED <<phase, result>>
Return == /\ phase = "missed" /\ phase' = "done"
          /\ result' = IF Fault = "skipRead" \/ ~exists THEN "missing" ELSE "loaded"
          /\ UNCHANGED exists
Next == Miss \/ CommitPeer \/ Return
CommittedRevisionVisible == phase # "done" \/ ~exists \/ result = "loaded"
Spec == Init /\ [][Next]_vars
=============================================================================
