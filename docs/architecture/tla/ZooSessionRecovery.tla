-------------------------- MODULE ZooSessionRecovery --------------------------
\* PR 3130 follow-up, findings 1, 6 through 12, and 18.
\* Expect a late 401 or delayed revoke to clear a replacement session without a guard.
\* Expect restart to reactivate a stale profile token if sign-out is only in memory.
\* CodeRabbit 4990981744 adds the error after the first stream chunk.
\* Sources are SecretStorage, profile saves, and stream position.
\* Sinks are getRequestAuth, clearZooCodeToken, and Task retry decisions.
\* Fixed run: 104 states. All five fault configs fail as expected.
\* TLC cost: about 3 seconds. The model found no issue beyond the review.
\* Review ratchet: four added behaviors. The older-writer downgrade is outside this model.
\* The clear action is atomic here. SecretStorage uses separate read and write operations.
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

Next == (\E activeProvider \in {"gateway", "pass"} : DiscoverPass(activeProvider))
        \/ Rotate \/ Reload \/ Send \/ FinishClear \/ SaveStaleProfile
        \/ (\E position \in {"before", "after"}, kind \in {"subscription", "transient"} :
             StreamError(position, kind))

CatalogCredentialIsScoped == sent[1] = "passCatalog" /\ sent[2][1] = "gateway" => sent[2][2] = "none"
CurrentRequest == sent[1] \in {"old", "new"} => sent[1] = sent[2]
SignedOutBlocksProfile == stored = "signed-out" => Resolve(cached) = "signed-out"
SubscriptionRequiresDecision == sent[1] = "subscription" => retry = "manual"
NoStaleClear == [][(stored = "new" /\ pending = "old") => stored' # "signed-out"]_stored
=============================================================================
