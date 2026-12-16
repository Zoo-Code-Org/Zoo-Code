# ProviderSecretGate ledger

Results and ratchet history moved out of ProviderSecretGate.tla to
keep the spec under the 300-line limit (cr-dry-run Major, PR #3058).

```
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
```
