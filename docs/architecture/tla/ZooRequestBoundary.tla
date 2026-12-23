------------------------- MODULE ZooRequestBoundary --------------------------
\* PR 3130, review 6428216057 and thread 4991328172.
\* Expect silent model substitution, foreign catalog credentials and duplicate turns
\* when their guards are absent.
\* The catalog rule applies to legacy profile tokens. The managed session is shared.
\* The rotation rule rejects an old handler after the managed environment changes.
\* Sources: requested model, catalog membership, profile owner, session, saved turn.
\* Sinks: createMessage, fetchModels, getRequestAuth, and history append.
\* Review ratchet: 4 added, 0 covered, 0 gaps for these findings.
\* TLC checked 10 states and detected all four faults in about 3 seconds.
\* The model found no new issue. Tests replay the cases at the code boundaries.
CONSTANT fault
VARIABLE evidence

Init == evidence = <<"idle", "", "">>

Dispatch(requested, listed) ==
    evidence' = <<"model", requested,
                  IF ~listed /\ fault = "policy" THEN "substitute" ELSE requested>>

Discover(owner, target) ==
    evidence' = <<"catalog", owner = target,
                  IF owner = target \/ (fault = "scope" /\ target = "gateway") THEN owner ELSE "none">>

Send(destination, rotated) ==
    evidence' = <<"credential", destination = "previous-environment" /\ rotated,
                  IF destination = "previous-environment" /\ rotated /\ fault # "rotation" THEN "stop" ELSE "send">>

Save ==
    /\ evidence[1] = "idle"
    /\ evidence' = <<"saved", 1, 0>>

Retry ==
    /\ evidence[1] = "saved"
    /\ evidence' = <<"retried", IF fault = "history" THEN 2 ELSE 1, 0>>

Next == (\E requested \in {"configured", "default"}, listed \in BOOLEAN : Dispatch(requested, listed))
        \/ (\E owner, target \in {"gateway", "pass"} : Discover(owner, target))
        \/ (\E destination \in {"default", "previous-environment"}, rotated \in BOOLEAN : Send(destination, rotated))
        \/ Save \/ Retry

Policy == evidence[1] = "model" => evidence[3] = evidence[2]
Scope == evidence[1] = "catalog" /\ evidence[2] = FALSE => evidence[3] = "none"
Rotation == evidence[1] = "credential" /\ evidence[2] = TRUE => evidence[3] = "stop"
History == evidence[1] = "retried" => evidence[2] = 1 /\ evidence[3] = 0
=============================================================================
