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
   F8. A stale-endpoint model fetch overwrites the current model list
       (PR #3058 thread r4935827483).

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

   Issue 1337 extension: the openai provider may have no API key. Three
   readers accept the keyless profile: validate.ts needs base URL plus
   model ID, checkExistApiConfig.ts counts it configured, and the
   requestOpenAiModels handler fetches models. GateFreeProviders and
   ModelFetchProviders model the gate and fetch exceptions; base cfgs
   admit "openai", sabotages admit none. hasBaseUrl/hasModelId are
   oracle input classes; F8 request ordering is modeled in
   ProviderModelFetchOrder.tla (round 3, thread r4949198951).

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
   base URL for openai (r4935827454). OpenAiValidatorRequiresModelId --
   F7: it also demands the model ID (r4935827454).
   KeylessOpenAiConfigured -- F7 conjoined: the gate's keyless answer
   equals the demanded fields, so an incomplete profile fails the gate
   (threads r4935827454, r4949198967).

   Sabotage: each Variant cfg changes one modeled set, the migration mode,
   or the gate guard, which reproduces the pre-fix or a plausible-buggy code path.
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
   must fail KeylessOpenAiPassesGate and KeylessOpenAiConfigured
   (thread r4935827441).
   OpenAiNoModelFetch empties ModelFetchProviders (pre-fix handler guard)
   and must fail KeylessOpenAiFetchesModels only (thread r4935827441).
   NoFieldGate sets KeylessFieldGuard = FALSE (a gate that ignores the
   demanded fields) and must fail KeylessOpenAiConfigured only (r4949198967).

   Cost: TLC 1.7.4, seconds per run. Base cfg: 312 states (2026-12-08,
   2026-12-15); round-3 counts: see the ledger. Ratchet history:
   ProviderSecretGate-ledger.md (moved out for the 300-line limit).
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
CONSTANT  KeylessFieldGuard    \* FALSE models a gate that ignores the demanded fields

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
   Every demanded field must be present, so the decision reads both. *)
OpenAiProfileComplete ==
    (("baseUrl" \in ValidatorOpenAiFields) => hasBaseUrl)
        /\ (("modelId" \in ValidatorOpenAiFields) => hasModelId)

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

(* The setup gate's answer, as checkExistKey computes it: a key counts,
   else the keyless path needs the provider exception and every demanded
   field. KeylessFieldGuard = FALSE models a field-blind gate. *)
SetupGatePasses ==
    IF hasKey
    THEN KeyOf(provider) \in CheckedSecretKeys
    ELSE provider \in GateFreeProviders
        /\ (~KeylessFieldGuard \/ OpenAiProfileComplete)

(* F7 conjoined: the keyless openai profile passes the gate exactly when
   the demanded fields are present; an incomplete profile fails the gate
   (thread r4949198967). *)
KeylessOpenAiConfigured ==
    (provider = "openai" /\ ~hasKey) =>
        (SetupGatePasses = OpenAiProfileComplete)

Spec == Init /\ [][Next]_vars
====
