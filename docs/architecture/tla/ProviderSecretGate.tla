---- MODULE ProviderSecretGate ----
(* Subsystem: provider profile activation -- which saved profiles pass the
   setup gate, and which key fields the settings store treats as secrets.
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

   Model: a decision-function spec plus one ordered step. Init picks one
   key-bound provider, whether its key is set, and whether a legacy plaintext
   copy exists. Migrate runs once in initialize. The readers are pure
   functions of the post-migration state. hadKey remembers a key saved before
   the upgrade; the post state alone cannot encode that fact.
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

   Invariants (each is the opposite of one failure):
   ConfiguredKeyPassesGate -- F1: a profile with its bound key set counts
   as configured.
   BoundKeyIsSecret -- F2: every bound key name is a secret-state key.
   RequiredKeyValidated -- F3: every provider whose key is required has a
   validator case.
   LegacyKeySurvives -- F4: after initialize, a key saved before the upgrade
   is in secret storage.

   Sabotage: each Variant cfg changes one modeled set or the migration mode,
   which reproduces the pre-fix code for that path.
   NoMimoGate must fail ConfiguredKeyPassesGate only.
   NoMimoRoute must fail BoundKeyIsSecret only.
   NoMimoRequired must fail RequiredKeyValidated only.
   LostLegacyKey sets MigrationMode = "none" (no migration) and must fail
   LegacyKeySurvives only.

   Results (2026-12-08, TLC 1.7.4): base cfg passes with 168 distinct
   states. NoMimoGate fails ConfiguredKeyPassesGate. NoMimoRoute fails
   BoundKeyIsSecret. NoMimoRequired fails RequiredKeyValidated. LostLegacyKey
   fails LegacyKeySurvives. Replay: the pre-fix code fails the tests listed in
   the PR; the fix makes them green. Null result: no in-scope sibling provider
   other than MiMo was found missing from the modeled sets. Poe is the one
   same-class finding outside the fix's scope (see the scope note).

   Ratchet (round 1, PR #2901): 0 covered, 1 added, 3 gap.
   added -- F4 migration (thread r4838574723): LegacyKeySurvives, the Migrate
   action, and the LostLegacyKey cfg.
   gap -- keyless gate rejection (r4838574735): the model checks which keys
   the gate accepts, not the gate's false return for a profile with no key.
   gap -- typed test fixtures (r4838574748): a TypeScript rule, no behavior.
   gap -- empty key vs unset key (r4838574758): hasKey models presence, not
   value validity; the truthiness detail stays in the unit tests.
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Providers
CONSTANTS CheckedSecretKeys
CONSTANT  SecretRouteKeys
CONSTANT  ValidatorCases
CONSTANT  RequiredKeyProviders
CONSTANT  MigrationMode        \* "store-then-clear" | "none"

VARIABLES provider, hasKey, hadKey, phase
vars == <<provider, hasKey, hadKey, phase>>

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

Init ==
    /\ provider \in Providers
    /\ phase = "pre"
    /\ hasKey \in BOOLEAN
    /\ hadKey \in BOOLEAN

(* initialize: a key saved in plaintext moves to secret storage first. *)
Migrate ==
    /\ phase = "pre"
    /\ phase' = "post"
    /\ provider' = provider
    /\ hadKey' = hadKey
    /\ IF MigrationMode = "store-then-clear"
       THEN hasKey' = (hasKey \/ hadKey)
       ELSE hasKey' = hasKey

Next == Migrate

TypeOK ==
    /\ provider \in Providers
    /\ hasKey \in BOOLEAN
    /\ hadKey \in BOOLEAN
    /\ phase \in {"pre", "post"}

(* F1 opposite: a profile with its bound key set counts as configured. *)
ConfiguredKeyPassesGate == hasKey => KeyOf(provider) \in CheckedSecretKeys

(* F2 opposite: every bound key name routes through secret storage. *)
BoundKeyIsSecret == KeyOf(provider) \in SecretRouteKeys

(* F3 opposite: every provider whose key is required has a validator case. *)
RequiredKeyValidated ==
    (provider \in RequiredKeyProviders) => (provider \in ValidatorCases)

(* F4 opposite: after initialize, a key saved before the upgrade is stored. *)
LegacyKeySurvives == (phase = "post") => (hadKey => hasKey)

Spec == Init /\ [][Next]_vars
====
