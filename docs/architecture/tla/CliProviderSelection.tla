---- MODULE CliProviderSelection ----
\* Models provider resolution for one CLI task session.
\* Source: resolveProvider in apps/cli/src/commands/cli/run.ts, which reads the
\* --provider flag and the settings file entry.
\* Sink: the provider block of the updateSettings message of ExtensionHost in
\* apps/cli/src/agent/extension-host.ts. The extension writes the keys one at
\* a time, so keys absent from the message keep the stored active profile.
\* Failure: a session with no explicit provider sends an openrouter provider
\* block anyway, so the imported profile settings never reach the request.
\* Invariants:
\*   ProfileKeptWhenUnspecified: no explicit provider, no provider block.
\*   ExplicitProviderWins: an explicit choice is the only provider named.
\* Run each config on CliProviderSelectionMC.tla. The MC module holds the
\* sabotage variant.
\* Expected before the run: the base cfg passes. The sabotage cfg fails
\* ProfileKeptWhenUnspecified only (ExplicitProviderWins still holds).
\* Result: the base cfg passes in 4 distinct states. The sabotage cfg fails in
\* 5 distinct states with ProfileKeptWhenUnspecified violated. No false alarm.
\* Not modeled: the accumulated stored settings across sessions. Each step is
\* one session; the write is the sink.
\* Not modeled: the allowlist guard and the API-key hard-exit. They gate the
\* entry path only; unit tests cover them (run.test.ts).
\* Not modeled: the roo models list command. It hardcodes openrouter by design.
\* Cost: TLC runs in under 1 second.
\* Review ratchet (PR #2841 round 1, 2026-12-09): covered 1, added 0, gap 1.
\*   covered - run.ts:222 thread: ProfileKeptWhenUnspecified already keeps
\*     the stored profile for a provider-less session; the onboarding copy
\*     now tells the user the same thing.
\*   gap - run.test.ts:204 thread: test robustness of the allowlist guard
\*     is not expressible in this model. The guard stays "Not modeled"; the
\*     unit test got an explicit API key instead.
\* Review ratchet (PR #2841 round 2, 2026-12-09): covered 0, added 0, gap 1.
\*   gap - run.test.ts:159 thread: rejecting a failure exit in the
\*     provider-less test is a test-assertion property, not a model
\*     behavior; the unit test now pins exitSpy.mock.calls to [[0]].

Providers == {"anthropic", "zai", "openrouter"}
Choices == {"none"} \cup Providers   \* "none" = no flag and no settings entry

VARIABLES chosen   \* the explicit provider choice, "none" when absent
VARIABLES applied  \* the provider block the session sends, "profile" = no keys

Init == chosen = "none" /\ applied = "profile"

\* The fixed resolution. An absent choice sends no provider keys. An explicit
\* choice names exactly that provider.
Resolve(c) == IF c = "none" THEN "profile" ELSE c

Next ==
    \E c \in Choices :
        chosen' = c /\ applied' = Resolve(c)

Spec == Init /\ [][Next]_<<chosen, applied>>

TypeOK == chosen \in Choices /\ applied \in {"profile"} \cup Providers

\* Invariant 1: without an explicit choice the message carries no provider keys.
ProfileKeptWhenUnspecified == chosen = "none" => applied = "profile"

\* Invariant 2: an explicit choice is the only provider the message names.
ExplicitProviderWins == chosen /= "none" => applied = chosen
====
