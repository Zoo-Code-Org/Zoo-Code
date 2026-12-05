---- MODULE AzureDeployment404Message ----
\* Subsystem: the message OpenAiHandler (src/api/providers/openai.ts) surfaces
\* for a chat-completions error from an Azure OpenAI endpoint.
\* Source: the request that sends model id D to an endpoint classified by
\* isAzureOpenAiBaseUrl (an azure.com host or the Use Azure flag; Azure AI
\* Inference URLs classify false and keep the generic message).
\* Sink: azureDeployment404Message in src/api/providers/utils/error-handler.ts,
\* wired at the five chat-completions catch sites of src/api/providers/openai.ts.
\* Failure: an Azure OpenAI 404 surfaces a generic message that does not name
\* the missing deployment or the endpoint, so misconfiguration cannot be
\* diagnosed from the message.
\* Invariant Azure404NamesDeployment: the opposite of the failure. Every
\* surfaced Azure 404 names the deployment, the endpoint, and the fix.
\* Invariant GenericPreserved: every non-Azure or non-404 error keeps the
\* generic message. No enrichment overreach.
\* Reachable domain: the deployment field is required by settings, so the model
\* admits only a nonempty deployment. Raw error text is an oracle.
\* Variants: Fixed is the fixed sink. Raw is the sink on main before the fix;
\* Raw must fail Azure404NamesDeployment. Overreach is a sink that enriches
\* every error; Overreach must fail GenericPreserved.
\* Replay: src/api/providers/__tests__/openai.spec.ts drives all five catch
\* sites with a mocked client; the grid test replays the same input domain.
\* Cost: TLC finishes in under 5 seconds. Agent time is not measured.
\* check.sh: Fixed holds (20 distinct states); Raw fails Azure404NamesDeployment
\* (4 states); Overreach fails GenericPreserved (2 states).
\* Findings (first pass): the Raw counterexample IS the issue repro. An Azure
\* class with status 404 arrives and the pre-fix sink emits the generic message.
\* No false alarm was recorded. A development-only TLC run caught an unprimed
\* sink read (Sink read the old state); the committed model decides on the
\* event's values.
\* Review ratchet: 0 covered, 0 added, 0 gap.
\* The model checks the sink decision, not the code. The replay and the tests
\* carry the claim about the code.

CONSTANTS Variant   \* "Fixed" or "Raw" or "Overreach"

VARIABLES azClass, status, deployment, surfaced
vars == <<azClass, status, deployment, surfaced>>

AzureClasses == {"azureHost", "azureFlag"}
NonAzureClasses == {"plain", "aiInference"}
Statuses == {404, 401, 429, 500, 0}
\* 0 stands for an error that carries no numeric HTTP status.
Deployments == {"my-deployment", "gpt-4o"}

TypeOK ==
    /\ azClass \in AzureClasses \union NonAzureClasses
    /\ status \in Statuses
    /\ deployment \in Deployments
    /\ surfaced \in [namesDeployment: BOOLEAN, namesEndpoint: BOOLEAN,
                     guidance: BOOLEAN, isGeneric: BOOLEAN]

Init ==
    /\ azClass = "plain"
    /\ status = 0
    /\ deployment = "my-deployment"
    /\ surfaced = [namesDeployment |-> FALSE, namesEndpoint |-> FALSE,
                   guidance |-> FALSE, isGeneric |-> TRUE]

IsAzure404 == azClass \in AzureClasses /\ status = 404

Named ==
    [namesDeployment |-> TRUE, namesEndpoint |-> TRUE,
     guidance |-> TRUE, isGeneric |-> FALSE]

Generic ==
    [namesDeployment |-> FALSE, namesEndpoint |-> FALSE,
     guidance |-> FALSE, isGeneric |-> TRUE]

\* The sink decides on the arriving event's values (c, s), not the old state.
Sink(c, s) ==
    IF Variant = "Fixed" THEN (IF c \in AzureClasses /\ s = 404 THEN Named ELSE Generic)
        ELSE IF Variant = "Raw" THEN Generic
        ELSE Named

\* One error arrives; the sink decides the surfaced message.
ErrorArrives(c, s, d) ==
    /\ azClass' = c
    /\ status' = s
    /\ deployment' = d
    /\ surfaced' = Sink(c, s)
    /\ UNCHANGED <<>>

Next == \E c \in AzureClasses \union NonAzureClasses :
            \E s \in Statuses : ErrorArrives(c, s, deployment)

\* State-predicate form: Next reaches every input combination, so TLC checks
\* each in every reachable state.
Azure404NamesDeployment ==
    IsAzure404 => (surfaced.namesDeployment /\ surfaced.namesEndpoint /\ surfaced.guidance)

GenericPreserved ==
    (~(azClass \in AzureClasses) \/ status # 404) => surfaced.isGeneric

Spec == Init /\ [][Next]_vars /\ []TypeOK
====
