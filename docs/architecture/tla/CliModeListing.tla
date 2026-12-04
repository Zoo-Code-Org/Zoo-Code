---- MODULE CliModeListing ----
\* Models `roo list modes` in apps/cli/src/commands/cli/list.ts.
\* Source: CustomModesManager.getCustomModes, which reads settings/custom_modes.yaml
\* (and .roomodes) from the context global storage. Sink: the listModes output,
\* printed by outputJson or outputModesText.
\* Failure: `roo list modes` binds its extension host to a throwaway temp storage
\* dir (ExtensionHostOptions.ephemeral = TRUE, so createVSCodeAPI gets a temp
\* storageDir), the manager reads an empty settings file, and the listing omits
\* every custom mode loaded in the user's real CLI storage.
\* Corrects the issue's race hypothesis: the omission is deterministic, not a
\* race with the manager's async load.
\* Invariant: ListingShowsLoadedCustom. Every custom mode slug loaded from the
\* real storage appears in the listing.
\* Run each config on CliModeListing.tla. CliModeListing.cfg uses the persistent
\* binding (the fix) and must pass. CliModeListing.EphemeralHost.cfg uses the
\* shipped binding (the bug) and must fail exactly this invariant.
\* Expected before the run: the shipped binding violates the invariant in the
\* model; the persistent binding satisfies it.
\* Result (2026-12-04): EphemeralHost.cfg fails ListingShowsLoadedCustom in 2
\* distinct states; CliModeListing.cfg passes in 2 distinct states.
\* Not modeled: the getModes error path (it returns the built-ins only), the
\* workspace .roomodes precedence order, and the cacheTTL reuse. None is
\* implicated by the failure.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).

CONSTANT BuiltIn       \* slugs of the five built-in modes
CONSTANT CustomSlugs   \* slugs loaded from the real storage settings file
CONSTANT Ephemeral     \* TRUE when the list host uses ephemeral storage

VARIABLE listed        \* mode slugs the listing shows

Variables == <<listed>>

Init == listed = {}    \* the CLI process starts with no listing

\* The slugs an ephemeral host can see. An ephemeral host gets a fresh temp
\* storage dir, so the manager reads no custom modes there.
HostCustomModes == IF Ephemeral THEN {} ELSE CustomSlugs

Next == listed' = BuiltIn \union HostCustomModes

Spec == Init /\ [][Next]_listed

TypeOK == listed \subseteq BuiltIn \union CustomSlugs

\* Safety Rule 1: a listing shows every custom mode loaded from the real
\* storage. The guard reads "a listing was produced"; Init has none.
ListingShowsLoadedCustom == listed # {} => CustomSlugs \subseteq listed

====
