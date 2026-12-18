---- MODULE AzureDeployment404Message ----
\* Subsystem: the message OpenAiHandler (src/api/providers/openai.ts) surfaces
\* for a chat-completions error from an Azure OpenAI endpoint.
\* Source: the request that sends model id D to an endpoint classified by
\* isAzureOpenAiBaseUrl (an azure.com host or the Use Azure flag; Azure AI
\* Inference URLs classify false and keep the generic message). The endpoint
\* URL may carry credentials (userinfo, query, fragment).
\* Sink: azureDeployment404Message in src/api/providers/utils/error-handler.ts,
\* wired at the five chat-completions catch sites of src/api/providers/openai.ts.
\* Failure: an Azure OpenAI 404 surfaces a generic message that does not name
\* the missing deployment or the endpoint, so misconfiguration cannot be
\* diagnosed from the message.
\* Failure 2 (PR 2870 review thread 4813886824): the surfaced message names the
\* endpoint verbatim, so credentials embedded in the endpoint URL reach the
\* message, the webview ask, and the saved task history.
\* Invariant Azure404NamesDeployment: the opposite of failure 1. Every
\* surfaced Azure 404 names the deployment, the endpoint, and the fix.
\* Invariant SurfacedEndpointCredFree: the opposite of failure 2. Every
\* surfaced message that names the endpoint names a credential-free form.
\* Invariant GenericPreserved: every non-Azure or non-404 error keeps the
\* generic message. No enrichment overreach.
\* Reachable domain: the deployment field is required by settings, so the model
\* admits only a nonempty deployment. Raw error text is an oracle; endpoint
\* shapes stand for the URL forms settings validation admits.
\* Variants: Fixed is the fixed sink (sanitizes the endpoint it names). Raw is
\* the sink on main before the fix; Raw must fail Azure404NamesDeployment.
\* Overreach is a sink that enriches every error; Overreach must fail
\* GenericPreserved. Leaky names the endpoint verbatim; Leaky must fail ONLY
\* SurfacedEndpointCredFree.
\* Replay: src/api/providers/__tests__/openai.spec.ts drives all five catch
\* sites with a mocked client; the grid test replays the same input domain,
\* and its endpoint-redaction cases replay the credential shapes.
\* Cost: TLC finishes in under 5 seconds. Agent time is not measured.
\* check.sh: Fixed holds (60 distinct states); Raw fails Azure404NamesDeployment
\* (8 states); Overreach fails GenericPreserved (2 states); Leaky fails
\* SurfacedEndpointCredFree (9 states). Each failing cfg violates exactly its
\* named invariant (per-cfg TLC run, violation line verified).
\* Findings (first pass): the Raw counterexample IS the issue repro. An Azure
\* class with status 404 arrives and the pre-fix sink emits the generic message.
\* No false alarm was recorded. A development-only TLC run caught an unprimed
\* sink read (Sink read the old state); the committed model decides on the
\* event's values.
\* Review ratchet: 0 covered, 1 added, 0 gap. Added SurfacedEndpointCredFree,
\* the endpointShape input dimension and the Leaky variant from PR 2870 review
\* thread 4813886824 (displayed endpoint could carry credentials).
\* The model checks the sink decision, not the code. The replay and the tests
\* carry the claim about the code.

CONSTANTS Variant   \* "Fixed" or "Raw" or "Overreach" or "Leaky"

VARIABLES azClass, status, deployment, endpointShape, surfaced
vars == <<azClass, status, deployment, endpointShape, surfaced>>

AzureClasses == {"azureHost", "azureFlag"}
NonAzureClasses == {"plain", "aiInference"}
Statuses == {404, 401, 429, 500, 0}
\* 0 stands for an error that carries no numeric HTTP status.
Deployments == {"my-deployment", "gpt-4o"}
EndpointShapes == {"clean", "query", "userinfo"}

TypeOK ==
    /\ azClass \in AzureClasses \union NonAzureClasses
    /\ status \in Statuses
    /\ deployment \in Deployments
    /\ endpointShape \in EndpointShapes
    /\ surfaced \in [namesDeployment: BOOLEAN, namesEndpoint: BOOLEAN,
                     guidance: BOOLEAN, isGeneric: BOOLEAN,
                     endpointCredFree: BOOLEAN]

Init ==
    /\ azClass = "plain"
    /\ status = 0
    /\ deployment = "my-deployment"
    /\ endpointShape = "clean"
    /\ surfaced = [namesDeployment |-> FALSE, namesEndpoint |-> FALSE,
                   guidance |-> FALSE, isGeneric |-> TRUE,
                   endpointCredFree |-> FALSE]

IsAzure404 == azClass \in AzureClasses /\ status = 404

\* The fixed sink sanitizes before naming, so the named endpoint is always
\* credential-free, whatever shape arrived.
Named ==
    [namesDeployment |-> TRUE, namesEndpoint |-> TRUE,
     guidance |-> TRUE, isGeneric |-> FALSE, endpointCredFree |-> TRUE]

\* The leaky sink names the endpoint verbatim: clean shapes stay safe.
LeakyNamed(e) ==
    [namesDeployment |-> TRUE, namesEndpoint |-> TRUE,
     guidance |-> TRUE, isGeneric |-> FALSE, endpointCredFree |-> (e = "clean")]

Generic ==
    [namesDeployment |-> FALSE, namesEndpoint |-> FALSE,
     guidance |-> FALSE, isGeneric |-> TRUE, endpointCredFree |-> FALSE]

\* The sink decides on the arriving event's values (c, s, e), not the old state.
Sink(c, s, e) ==
    IF Variant = "Fixed" THEN (IF c \in AzureClasses /\ s = 404 THEN Named ELSE Generic)
        ELSE IF Variant = "Raw" THEN Generic
        ELSE IF Variant = "Overreach" THEN Named
        ELSE (IF c \in AzureClasses /\ s = 404 THEN LeakyNamed(e) ELSE Generic)

\* One error arrives; the sink decides the surfaced message.
ErrorArrives(c, s, d, e) ==
    /\ azClass' = c
    /\ status' = s
    /\ deployment' = d
    /\ endpointShape' = e
    /\ surfaced' = Sink(c, s, e)

Next == \E c \in AzureClasses \union NonAzureClasses :
            \E s \in Statuses :
            \E e \in EndpointShapes : ErrorArrives(c, s, deployment, e)

\* State-predicate form: Next reaches every input combination, so TLC checks
\* each in every reachable state.
Azure404NamesDeployment ==
    IsAzure404 => (surfaced.namesDeployment /\ surfaced.namesEndpoint /\ surfaced.guidance)

\* A message that names the endpoint names a form without credentials.
SurfacedEndpointCredFree == surfaced.namesEndpoint => surfaced.endpointCredFree

GenericPreserved ==
    (~(azClass \in AzureClasses) \/ status # 404) => surfaced.isGeneric

Spec == Init /\ [][Next]_vars /\ []TypeOK
====
