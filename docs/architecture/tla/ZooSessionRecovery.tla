-------------------------- MODULE ZooSessionRecovery --------------------------
\* PR 3130 follow-up, findings 1, 6 through 12, and 18.
\* Expect a late 401 or delayed revoke to clear a replacement session without a guard.
\* Expect restart to reactivate a stale profile token if sign-out is only in memory.
\* CodeRabbit 4990981744 adds the error after the first stream chunk.
\* Sources are SecretStorage, profile saves, and stream position.
\* Sinks are getRequestAuth, clearZooCodeToken, and Task retry decisions.
\* Earlier fixed run: 104 states. All five fault configs fail as expected.
\* TLC cost: about 3 seconds. The model found no issue beyond the review.
\* Review ratchet: four added behaviors. The older-writer downgrade is outside this model.
\* The clear action is atomic here. SecretStorage uses separate read and write operations.
\* #3096 managed connection: expect profile URL/header overrides and active-store gating to fail.
\* Source: Zoo auth cache and legacy inputs. Sinks: Gateway/Pass requests and catalogs.
\* The new decision reads no profile store. Parsing and network results are oracles.
\* One input models storage failure; connection resolution must not depend on it.
\* Earlier managed run: 5288 states; all nine fault configs failed. Gate cost: about 30 seconds.
\* No new model variable is added. The model found no new issue beyond the expected faults.
\* Managed ratchet: 4 added rules, 0 covered, 0 gaps; baseline tests replay old routing and writes.
\* Tests cover the real auth service, handlers, catalog fetcher and callback. Network calls are mocked.
\* Rebase on #3000: the schema drops stored URLs. Legacy token fallback retains the upstream contract.
\* Superseded 1 legacy-origin rule and its fault. Managed endpoint, session and header rules remain.
\* Expected: base and remaining faults pass their gates. No new state variable.
CONSTANT fault
VARIABLES stored, cached, profile, pending, sent, retry

Init ==
    /\ stored = "old"
    /\ cached = "old"
    /\ profile = "old"
    /\ pending = "none"
    /\ sent = <<"none", "none">>
    /\ retry = "none"

Resolve(session) == IF session = "unset" THEN profile ELSE session

Rotate ==
    /\ stored = "old"
    /\ stored' = "new"
    /\ UNCHANGED <<cached, profile, pending, sent, retry>>

Reload ==
    /\ cached' = IF fault = "restart" /\ stored = "signed-out" THEN "unset" ELSE stored
    /\ UNCHANGED <<stored, profile, pending, sent, retry>>

Send ==
    /\ cached \in {"old", "new"}
    /\ pending = "none"
    /\ pending' = IF fault = "constructor" THEN "old" ELSE cached
    /\ sent' = <<cached, pending'>>
    /\ UNCHANGED <<stored, cached, profile, retry>>

FinishClear ==
    /\ pending \in {"old", "new"}
    /\ LET observed == IF fault = "cache" THEN cached ELSE stored IN
       stored' = IF observed = pending THEN "signed-out" ELSE stored
    /\ cached' = stored'
    /\ pending' = "none"
    /\ UNCHANGED <<profile, sent, retry>>

SaveStaleProfile ==
    /\ profile' = "old"
    /\ UNCHANGED <<stored, cached, pending, sent, retry>>

StreamError(position, kind) ==
    /\ retry' = IF kind = "transient" \/ (fault = "midstream" /\ position = "after")
                THEN "automatic" ELSE "manual"
    /\ sent' = <<kind, position>>
    /\ UNCHANGED <<stored, cached, profile, pending>>

DiscoverPass(activeProvider) ==
    /\ LET fallback == IF activeProvider = "pass" \/ fault = "foreignProfile" THEN profile ELSE "none" IN
       sent' = <<"passCatalog", <<activeProvider, fallback>>>>
    /\ UNCHANGED <<stored, cached, profile, pending, retry>>

ManagedToken(cache, legacy) ==
    IF cache = "managed" THEN "new"
    ELSE IF cache = "signed-out" \/ ~legacy THEN "none"
    ELSE "old"

ObserveConnection(provider, cache, origin, legacy, headers, storage) ==
    /\ (provider = "gateway" \/ origin \in {"none", "same"})
    /\ LET token == IF fault = "storageGate" /\ storage # "available" THEN "none"
                     ELSE ManagedToken(cache, legacy)
            destination == IF fault = "profileEndpoint" /\ origin = "foreign" THEN "foreign"
                           ELSE IF provider = "gateway" THEN "managed-gateway" ELSE "managed-pass"
            forwarded == IF fault = "managedHeaders" /\ headers THEN "custom" ELSE "generated"
       IN sent' = <<"connection", <<provider, cache, origin, legacy, headers, storage>>,
                    <<destination, token, forwarded>>>>
    /\ UNCHANGED <<stored, cached, profile, pending, retry>>

ManagedConnection == sent[1] = "connection" =>
    /\ sent[3][1] = (IF sent[2][1] = "gateway" THEN "managed-gateway" ELSE "managed-pass")
    /\ sent[3][2] = (IF sent[2][2] = "managed" THEN "new"
                      ELSE IF sent[2][2] = "signed-out" \/ ~sent[2][4] THEN "none"
                      ELSE "old")
    /\ sent[3][3] = "generated"

\* #3112 simplification: sign-in publishes a notification and does not write saved profiles.
\* Expect the seedProfile fault to fail. Real callback tests observe no profile I/O. Base: 5312 states; all ten faults fail.
Notify == /\ profile' = IF fault = "seedProfile" THEN "new" ELSE profile
          /\ sent' = <<"notification", profile, profile'>>
          /\ UNCHANGED <<stored, cached, pending, retry>>
NotificationPreservesProfile == sent[1] = "notification" => sent[2] = sent[3]

Next == (\E provider \in {"gateway", "pass"}, cache \in {"managed", "unset", "signed-out"},
              origin \in {"none", "same", "foreign", "invalid"}, legacy, headers \in BOOLEAN,
              storage \in {"available", "unavailable", "failed"} :
              ObserveConnection(provider, cache, origin, legacy, headers, storage))
        \/ (\E activeProvider \in {"gateway", "pass"} : DiscoverPass(activeProvider))
        \/ Rotate \/ Reload \/ Send \/ FinishClear \/ SaveStaleProfile \/ Notify
        \/ (\E position \in {"before", "after"}, kind \in {"subscription", "transient"} :
             StreamError(position, kind))

CatalogCredentialIsScoped == sent[1] = "passCatalog" /\ sent[2][1] = "gateway" => sent[2][2] = "none"
CurrentRequest == sent[1] \in {"old", "new"} => sent[1] = sent[2]
SignedOutBlocksProfile == stored = "signed-out" => Resolve(cached) = "signed-out"
SubscriptionRequiresDecision == sent[1] = "subscription" => retry = "manual"
NoStaleClear == [][(stored = "new" /\ pending = "old") => stored' # "signed-out"]_stored
=============================================================================
