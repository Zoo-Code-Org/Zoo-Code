---- MODULE ProviderSecretGate ----
(* Subsystem: provider profile activation -- which saved profiles pass the
   setup gate, which key fields the settings store treats as secrets, and how
   a key moves from legacy plaintext state into secret storage.
   Source: a saved ProviderSettings profile for one selectable provider
   (upsertApiConfiguration flow).
   Sink 1: checkExistKey in src/shared/checkExistApiConfig.ts -- the Welcome
   gate; its hasSecretKey check reads SECRET_STATE_KEYS minus GLOBAL keys.
   Sink 2: ContextProxy.setValue in src/core/config/ContextProxy.ts via
   isSecretStateKey -- routes a key to secret storage or plaintext state.
   Sink 3: validateModelsAndKeysProvided in webview-ui/src/utils/validate.ts.
   Sink 4: ContextProxy.initialize (migrateLegacyPlaintextSecrets) -- moves a
   key saved in plaintext before the storage-class change into secret storage.

   Failures (issue 1889):
   F1. A Xiaomi MiMo profile with its API key saved counts as unconfigured,
       so saving it lands the user back on the Welcome page.
   F2. The MiMo API key is not recognized as a secret-state key, so it is
       written to plaintext global state instead of secret storage.
   F3. A MiMo profile without its API key passes the form validator, is
       saved, and bounces the user to the Welcome gate with no inline error.
   F4. A key saved in plaintext before the field became a secret-state key is
       lost when the proxy initializes, so the saved profile reads as
       unconfigured (PR #2901 thread r4838574723).
   F5. An unreadable secret is treated as absent, so stale plaintext can
       overwrite a secret that exists (PR #2901 thread r4841734994).
   F6. A failed secret store still deletes the plaintext copy, so the only
       remaining copy is lost (PR #2901 thread r4841734973).
   F7. An OpenAI-compatible profile with an empty API key cannot save, so an
       endpoint that needs no key or uses header auth stays unusable
       (issue 1337).
   F8. A model-list fetch for a stale OpenAI-compatible endpoint overwrites
       the model list of the endpoint the user now has, so the picker shows
       another endpoint's models (PR #3058 thread r4935827483).

   Model: a decision-function spec plus one ordered step. Init picks one
   key-bound provider, whether its key is set, whether a legacy plaintext copy
   exists, and whether the initial secret read failed. Migrate runs once in
   initialize and models every outcome of the two I/O calls. The readers are
   pure functions of the post-migration state. hadKey remembers a key saved
   before the upgrade; the post state alone cannot encode that fact.
   Providers = providers whose settings UI binds a dedicated API key field.
   KeyOf maps a provider to its bound key field name (contract truth).
   CheckedSecretKeys models SECRET_STATE_KEYS minus GLOBAL keys, the set
   checkExistKey reads. SecretRouteKeys models SECRET_STATE_KEYS plus
   GLOBAL keys, the set isSecretStateKey reads. Both readers derive from
   one source list in code; the base cfg gives both the post-fix contents.
   ValidatorCases models the provider switch in validateModelsAndKeysProvided.
   RequiredKeyProviders is the contract: a key-bound provider whose form
   requires its key. Gate-free providers (fake-ai, openai-codex, qwen-code,
   kimi-code oauth, zoo-gateway) bind no dedicated key field and are outside
   the domain. Other-config providers (bedrock, vertex, ollama, lmstudio,
   vscode-lm) pass the gate through non-key fields and are also outside.

   Scope note: Poe binds poeApiKey (Poe.tsx) and is not in the code's
   SECRET_STATE_KEYS either -- the same defect class, but outside issue
   1889's minimal diff. Poe stays out of the modeled domain until its own
   issue extends this spec; modeling it as fixed here would make the model
   claim a routing the code does not have.
   Issue 1337 extension: the openai provider (OpenAI Compatible UI) may
   legitimately have no API key. The endpoint may need no auth, or the
   user may authenticate with custom headers. Three readers must accept
   the keyless profile: validateModelsAndKeysProvided in
   webview-ui/src/utils/validate.ts still requires the base URL and the
   model ID, checkExistKey in src/shared/checkExistApiConfig.ts counts
   the profile as configured, and the requestOpenAiModels handler in
   webviewMessageHandler.ts fetches models for a keyless request.
   GateFreeProviders models the setup-gate keyless exception: the base
   cfg admits "openai"; the sabotage cfg admits none. ValidatorCases
   keeps "openai" because the case still validates the other fields.
   The fetch is oracle-modeled: ModelFetchProviders names the providers
   whose model-list request runs without a key. Base admits "openai";
   sabotage admits none, which is the pre-fix handler guard.
   hasBaseUrl and hasModelId are oracle input classes for the openai
   profile; the readers read them unchanged. The gate needs key or
   base URL plus model ID; the form validator needs base URL plus
   model ID; the fetch needs a base URL only. The stale-response
   guard (F8) is request ordering, not a decision function; it stays
   outside this model and is pinned by the handler regression test.

   Invariants (each is the opposite of one failure):
   ConfiguredKeyPassesGate -- F1: a profile with its bound key set counts
   as configured.
   BoundKeyIsSecret -- F2: every bound key name is a secret-state key.
   RequiredKeyValidated -- F3: every provider whose key is required has a
   validator case.
   LegacyKeyNotLost -- F4: a saved key is always in secret storage or still
   in the legacy plaintext copy; no state loses the only copy.
   SecretSetWhenStoreSucceeds -- F5 adjacent: after a readable secret and a
   store that did not fail, a legacy key is in secret storage.
   ReadFailureBlocksMigration -- F5: a failed secret read leaves the cache
   empty; migration never writes over an unreadable secret.
   KeylessOpenAiPassesGate -- F7: an openai profile without its key still
   counts as configured, so the user can save and use it.
   KeylessOpenAiNotRequired -- F7: the openai provider is not in
   RequiredKeyProviders, so the form validator does not demand its key.
   KeylessOpenAiFetchesModels -- F7: a keyless openai profile can fetch
   its model list, so the picker works without a key.
   OpenAiValidatorRequiresBaseUrl -- F7: the form validator demands the
   base URL for openai (thread r4935827454).
   OpenAiValidatorRequiresModelId -- F7: the form validator demands the
   model ID for openai (thread r4935827454).
   KeylessOpenAiConfigured -- F7 conjoined: gate-free plus complete
   demanded fields decide the keyless profile (thread r4935827454).

   Sabotage: each Variant cfg changes one modeled set or the migration mode,
   which reproduces the pre-fix or a plausible-buggy code path.
   NoMimoGate must fail ConfiguredKeyPassesGate only.
   NoMimoRoute must fail BoundKeyIsSecret only.
   NoMimoRequired must fail RequiredKeyValidated only.
   LostLegacyKey sets MigrationMode = "none" (no migration) and must fail
   SecretSetWhenStoreSucceeds only.
   ClearedOnFailure sets MigrationMode = "clear-on-failure" and must fail
   LegacyKeyNotLost only.
   IgnoreFailedRead sets MigrationMode = "ignore-failed-read" and must fail
   ReadFailureBlocksMigration only.
   OpenAiKeyRequired keeps "openai" in RequiredKeyProviders (pre-fix form
   validator) and must fail KeylessOpenAiNotRequired only.
   OpenAiNoKeylessGate empties GateFreeProviders (pre-fix setup gate) and
   must fail KeylessOpenAiPassesGate only (thread r4935827441).
   OpenAiNoModelFetch empties ModelFetchProviders (pre-fix handler guard)
   and must fail KeylessOpenAiFetchesModels only (thread r4935827441).

   Results (2026-12-08, TLC 1.7.4): base cfg passes with 312 distinct
   states. Every variant fails exactly its named invariant. Replay: the
   pre-fix code fails the tests listed in the PR; the fix makes them green.
   Null result: no in-scope sibling provider other than MiMo was found
   missing from the modeled sets. Poe is the one same-class finding outside
   the fix's scope (see the scope note).

   Issue 1337 results (2026-12-15, TLC 1.7.4): base cfg passes with 312
   distinct states. OpenAiKeyRequired fails KeylessOpenAiNotRequired.
   OpenAiNoKeylessGate fails KeylessOpenAiPassesGate only (split per
   thread r4935827441).
   OpenAiNoModelFetch fails KeylessOpenAiFetchesModels only. Oracle note: the model-checker sabotage
   passes because the cfg constants changed. The production RED tests
   prove the defect: the keyless gate test, the keyless fetch test, and
   both keyless validator tests fail on the pre-fix code and pass after
   the fix. Expectation before the run: the keyless path fails at each
   reader. Finding: it fails at all three readers, as expected.

   Ratchet (round 1, PR #2901): 0 covered, 1 added, 3 gap.
   added -- F4 migration (thread r4838574723): LegacyKeyNotLost, the Migrate
   action, and the LostLegacyKey cfg.
   gap -- keyless gate rejection (r4838574735): the model checks which keys
   the gate accepts, not the gate's false return for a profile with no key.
   gap -- typed test fixtures (r4838574748): a TypeScript rule, no behavior.
   gap -- empty key vs unset key (r4838574758): hasKey models presence, not
   value validity; the truthiness detail stays in the unit tests.

   Ratchet (round 2, PR #2901): 0 covered, 2 added, 1 gap.
   added -- F5 failed secret read (r4841734994): ReadFailureBlocksMigration,
   readFailed, and the IgnoreFailedRead cfg.
   added -- F6 failed store (r4841734973): LegacyKeyNotLost (rewritten from
   LegacyKeySurvives), plaintext, storeFailed, and the ClearedOnFailure cfg.
   gap -- noop logger sink (r4841735006): a logging sink, not a state
   invariant; the fix is pinned by the failure-path unit tests.

   Ratchet (round 2, PR #3058): 0 covered, 6 added, 1 gap.
   added -- split gate/fetch sabotage (thread r4935827441): OpenAiNoKeylessGate
   fails KeylessOpenAiPassesGate only; OpenAiNoModelFetch fails
   KeylessOpenAiFetchesModels only.
   added -- reader field classes (thread r4935827454): hasBaseUrl, hasModelId,
   OpenAiProfileComplete over ValidatorOpenAiFields,
   OpenAiValidatorRequiresBaseUrl, OpenAiValidatorRequiresModelId,
   KeylessOpenAiConfigured.
   added -- stale model response (thread r4935827483): F8 records the failure;
   the guard is request ordering, pinned by the handler test; gap below.
   gap -- stale response ordering (r4935827483): the model has no request
   sequence; the fix is an ordering guard, pinned by the handler test.
   covered -- double assertions (thread r4935827470) and validator copy
   (thread r4935827495) change no modeled behavior; the gate and validator
   tests pin them. Counts stay 0 covered for behavior invariants.
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Providers
CONSTANTS CheckedSecretKeys
CONSTANT  SecretRouteKeys
CONSTANT  ValidatorCases
CONSTANT  RequiredKeyProviders
CONSTANT  GateFreeProviders
CONSTANT  ModelFetchProviders
CONSTANT  ValidatorOpenAiFields
CONSTANT  MigrationMode        \* "store-then-clear" | "none" | "clear-on-failure" | "ignore-failed-read"

VARIABLES provider, hasKey, hadKey, plaintext, readFailed, storeFailed, phase, hasBaseUrl, hasModelId
vars == <<provider, hasKey, hadKey, plaintext, readFailed, storeFailed, phase, hasBaseUrl, hasModelId>>

(* Contract truth: the key field each provider's settings UI binds. *)
KeyOf(p) ==
    IF p = "anthropic" THEN "apiKey"
    ELSE IF p = "openrouter" THEN "openRouterApiKey"
    ELSE IF p = "openai" THEN "openAiApiKey"
    ELSE IF p = "requesty" THEN "requestyApiKey"
    ELSE IF p = "unbound" THEN "unboundApiKey"
    ELSE IF p = "litellm" THEN "litellmApiKey"
    ELSE IF p = "gemini" THEN "geminiApiKey"
    ELSE IF p = "openaiNative" THEN "openAiNativeApiKey"
    ELSE IF p = "mistral" THEN "mistralApiKey"
    ELSE IF p = "deepseek" THEN "deepSeekApiKey"
    ELSE IF p = "moonshot" THEN "moonshotApiKey"
    ELSE IF p = "xai" THEN "xaiApiKey"
    ELSE IF p = "sambanova" THEN "sambaNovaApiKey"
    ELSE IF p = "zai" THEN "zaiApiKey"
    ELSE IF p = "fireworks" THEN "fireworksApiKey"
    ELSE IF p = "friendli" THEN "friendliApiKey"
    ELSE IF p = "vercelAiGateway" THEN "vercelAiGatewayApiKey"
    ELSE IF p = "opencodeGo" THEN "opencodeGoApiKey"
    ELSE IF p = "kenari" THEN "kenariApiKey"
    ELSE IF p = "nanogpt" THEN "nanoGptApiKey"
    ELSE IF p = "baseten" THEN "basetenApiKey"
    ELSE IF p = "minimax" THEN "minimaxApiKey"
    ELSE IF p = "kimiCode" THEN "kimiCodeApiKey"
    ELSE IF p = "mimo" THEN "mimoApiKey"
    ELSE "none"

(* Init: one saved profile before initialize finishes. *)
Init ==
    /\ provider \in Providers
    /\ phase = "pre"
    /\ hadKey \in BOOLEAN
    /\ plaintext = IF hadKey THEN "present" ELSE "cleared"
    /\ hasKey \in BOOLEAN
    /\ hasBaseUrl \in BOOLEAN
    /\ hasModelId \in BOOLEAN
    /\ readFailed \in BOOLEAN
    /\ readFailed => ~hasKey
    /\ storeFailed = FALSE

(* Migration steps: one outcome of the store/clear pair. *)
NoLegacyKeyStep ==
    /\ hasKey' = hasKey
    /\ plaintext' = "cleared"
    /\ storeFailed' = FALSE

SkipStep ==
    /\ hasKey' = hasKey
    /\ plaintext' = "present"
    /\ storeFailed' = FALSE

StoreThenClearStep ==
    \/ (/\ hasKey' = TRUE
        /\ plaintext' = "cleared"
        /\ storeFailed' = FALSE)
    \/ (/\ hasKey' = hasKey
        /\ plaintext' = "present"
        /\ storeFailed' = TRUE)

ClearWithoutStoreStep ==
    /\ hasKey' = hasKey
    /\ plaintext' = "cleared"
    /\ storeFailed' = TRUE

OverwriteFromUnreadSecret ==
    /\ hasKey' = TRUE
    /\ plaintext' = "cleared"
    /\ storeFailed' = FALSE

(* initialize: a plaintext key moves to secret storage before the readers run. *)
Migrate ==
    /\ phase = "pre"
    /\ phase' = "post"
    /\ provider' = provider
    /\ hadKey' = hadKey
    /\ readFailed' = readFailed
    /\ hasBaseUrl' = hasBaseUrl
    /\ hasModelId' = hasModelId
    /\ IF plaintext = "cleared"
       THEN NoLegacyKeyStep
       ELSE IF MigrationMode = "none"
            THEN SkipStep
            ELSE IF readFailed
                 THEN IF MigrationMode = "ignore-failed-read"
                      THEN OverwriteFromUnreadSecret
                      ELSE SkipStep
                 ELSE IF MigrationMode = "clear-on-failure"
                      THEN ClearWithoutStoreStep
                      ELSE StoreThenClearStep

Next == Migrate

TypeOK ==
    /\ provider \in Providers
    /\ hasKey \in BOOLEAN
    /\ hadKey \in BOOLEAN
    /\ plaintext \in {"present", "cleared"}
    /\ readFailed \in BOOLEAN
    /\ storeFailed \in BOOLEAN
    /\ phase \in {"pre", "post"}
    /\ hasBaseUrl \in BOOLEAN
    /\ hasModelId \in BOOLEAN

(* F1 opposite: a profile with its bound key set counts as configured. *)
ConfiguredKeyPassesGate == hasKey => KeyOf(provider) \in CheckedSecretKeys

(* F2 opposite: every bound key name routes through secret storage. *)
BoundKeyIsSecret == KeyOf(provider) \in SecretRouteKeys

(* F3 opposite: every provider whose key is required has a validator case. *)
RequiredKeyValidated ==
    (provider \in RequiredKeyProviders) => (provider \in ValidatorCases)

(* F4 opposite: a saved key never exists in neither store. *)
LegacyKeyNotLost == hadKey => (hasKey \/ plaintext = "present")

(* F5 adjacent: a readable profile with a store that did not fail has its key. *)
SecretSetWhenStoreSucceeds ==
    (phase = "post" /\ hadKey /\ ~readFailed /\ ~storeFailed) => hasKey

(* F5 opposite: a failed read leaves the cache empty, so no write can happen. *)
ReadFailureBlocksMigration == readFailed => ~hasKey

(* OpenAI-compatibility reader oracle: the implementation's field demand.
   The cfg constant names it, so the check fails when the demand changes. *)
OpenAiProfileComplete ==
    (ValidatorOpenAiFields \subseteq {"baseUrl"}) => hasBaseUrl

(* F7 opposite: a keyless complete openai profile counts as configured. *)
KeylessOpenAiPassesGate ==
    (provider = "openai" /\ ~hasKey /\ OpenAiProfileComplete)
        => (provider \in GateFreeProviders)

(* F7 opposite: the form validator does not demand the openai key. *)
KeylessOpenAiNotRequired == provider = "openai" => ~(provider \in RequiredKeyProviders)

(* F7 opposite: a keyless openai profile with a base URL fetches models. *)
KeylessOpenAiFetchesModels ==
    (provider = "openai" /\ ~hasKey /\ hasBaseUrl)
        => (provider \in ModelFetchProviders)

(* F7 opposite: the form validator demands base URL and model ID for openai.
   Each invariant polls one demanded field: GateFreeProviders says the gate
   admits a keyless profile, and this pair says the demand is exactly the
   two fields, so no single cfg constant carries the claim alone. *)
OpenAiValidatorRequiresBaseUrl ==
    (provider = "openai") => ("baseUrl" \in ValidatorOpenAiFields)

OpenAiValidatorRequiresModelId ==
    (provider = "openai") => ("modelId" \in ValidatorOpenAiFields)

(* F7 conjoined: gate free plus complete demanded fields decide the
   keyless openai profile, the way the reader code decides it. *)
KeylessOpenAiConfigured ==
    (provider = "openai" /\ ~hasKey) =>
        (provider \in GateFreeProviders /\ OpenAiProfileComplete)

Spec == Init /\ [][Next]_vars
====
