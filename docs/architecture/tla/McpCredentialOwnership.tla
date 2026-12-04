---- MODULE McpCredentialOwnership ----
EXTENDS Naturals
\* Review #2762: added #9, #10, #11, #12, #13. The review came before this model.
\* Source: tokens reads stored data and discovery. Sink: refresh request, save, delete, and log.
\* Failure: two providers consume one rotating token and lose a result.
\* Failure: refresh mixes registrations, or stale discovery deletes current data.
\* Failure: discovery uses unsafe transport, or an issuer mismatch has no log.
\* Invariants: SharedRefresh, BoundRegistration, KeepCredential, SafeDiscovery, ReportMismatch.
\* Expect: separate requests, mixed registration, deletion, and unsafe discovery each fail.
\* Scope: two overlapping callers in one window share a storage service. Credential identity and responses are oracles.
\* Gap: separate windows and storage wrappers have no shared refresh or storage CAS.
\* Property tests: McpOAuthClientProvider.spec.ts, SecretStorageService.spec.ts, and utils/__tests__/oauth.spec.ts.
\* Simplification: use one pending request per credential. Derive requests from caller assignments.
\* Failure: a provider cache joins an older credential, or a duplicate caller loses the shared error.
\* Invariants: SharedRefresh, CurrentCredentialResult, and SettledResult. Result values are oracles.
\* Expect: one coordinator preserves success, rejection, retry, and replacement behavior.
\* Expect: the local-cache variant fails after replacement. Separate requests fail SharedRefresh.
\* Sources: https://pkg.go.dev/golang.org/x/sync/singleflight and RFC 9700 section 4.14.2.
\* Source: _loadTokens reads the storage key and token. Sink: refresh map lookup and caller result.
\* Result: fixed holds in 222 states. All seven variants fail, including local cache and skipped error handling.
\* Replay: restoring the former local cache fails two shared-error cases and the credential-replacement case.
\* Fixed provider and storage suites pass 177 tests. Identity cases check every storage reader and writer.
\* Finding: the local cache can join an old credential and return a rejection outside the shared handler.
\* The larger state count represents overlap, replacement, and response settlement. Requests are now derived.
\* Review ratchet: added 2, covered 0, gap 1. Repeated calls after settlement use real-code retry tests.
\* Cost: one agent, about 10 minutes. The proposal came before these invariants. No new dependency.
\* This model does not prove the code.
CONSTANTS ShareRefresh, BindRegistration, KeepMismatch, GuardIssuer, LogMismatch, LocalRefreshCache, HandleSharedFailure
Callers == {1, 2}
Slots == {1, 2} \X {0, 1, 2}
VARIABLES current, sameProvider, calls, seen, outcomes, returned, mixed, deleted, unsafe, silent
vars == <<current, sameProvider, calls, seen, outcomes, returned, mixed, deleted, unsafe, silent>>
Init == current = 1 /\ sameProvider \in BOOLEAN
    /\ calls = [p \in Callers |-> <<0, 0>>] /\ seen = [p \in Callers |-> 0]
    /\ outcomes = [k \in Slots |-> "pending"] /\ returned = [p \in Callers |-> "waiting"]
    /\ mixed = FALSE /\ deleted = FALSE /\ unsafe = FALSE /\ silent = FALSE
Requests == {calls[p] : p \in {c \in Callers : seen[c] # 0}}
Pending == {k \in Requests : outcomes[k] = "pending"}
Read ==
    /\ \E p \in Callers :
        /\ seen[p] = 0 /\ (p = 1 \/ (seen[1] # 0 /\ Pending # {}))
        /\ LET slot == IF LocalRefreshCache /\ sameProvider /\ Pending # {}
                       THEN CHOOSE k \in Pending : TRUE
                       ELSE <<current, IF ShareRefresh THEN 0 ELSE p>>
           IN calls' = [calls EXCEPT ![p] = slot]
        /\ seen' = [seen EXCEPT ![p] = current]
    /\ UNCHANGED <<current, sameProvider, outcomes, returned, mixed, deleted, unsafe, silent>>
Replace ==
    /\ current = 1 /\ current' = 2
    /\ UNCHANGED <<sameProvider, calls, seen, outcomes, returned, mixed, deleted, unsafe, silent>>
Complete ==
    /\ \E k \in Pending, result \in {"ok", "retry", "rejected"} : outcomes' = [outcomes EXCEPT ![k] = result]
    /\ UNCHANGED <<current, sameProvider, calls, seen, returned, mixed, deleted, unsafe, silent>>
Return ==
    /\ \E p \in Callers :
        /\ seen[p] # 0 /\ returned[p] = "waiting" /\ outcomes[calls[p]] # "pending"
        /\ returned' = [returned EXCEPT ![p] =
            IF ~HandleSharedFailure /\ sameProvider /\ p = 2 /\ calls[1] = calls[2]
               /\ outcomes[calls[p]] # "ok" THEN "thrown" ELSE outcomes[calls[p]]]
    /\ UNCHANGED <<current, sameProvider, calls, seen, outcomes, mixed, deleted, unsafe, silent>>
Registration ==
    /\ \E changed \in BOOLEAN : mixed' = (changed /\ ~BindRegistration)
    /\ UNCHANGED <<current, sameProvider, calls, seen, outcomes, returned, deleted, unsafe, silent>>
Discovery ==
    /\ \E mismatch \in BOOLEAN, secure \in BOOLEAN :
        /\ deleted' = (mismatch /\ ~KeepMismatch)
        /\ unsafe' = (~secure /\ ~GuardIssuer)
        /\ silent' = (mismatch /\ ~LogMismatch)
    /\ UNCHANGED <<current, sameProvider, calls, seen, outcomes, returned, mixed>>
Next == Read \/ Replace \/ Complete \/ Return \/ Registration \/ Discovery
Spec == Init /\ [][Next]_vars
SharedRefresh == \A p, q \in Callers : seen[p] # 0 /\ seen[p] = seen[q] => calls[p] = calls[q]
CurrentCredentialResult == \A p \in Callers : seen[p] # 0 => calls[p][1] = seen[p]
SettledResult == \A p \in Callers : returned[p] # "waiting" => returned[p] = outcomes[calls[p]]
BoundRegistration == ~mixed
KeepCredential == ~deleted
SafeDiscovery == ~unsafe
ReportMismatch == ~silent
====
