# MCP dynamic tool loading

Issue #578 adds a task-scoped gate to API tool declarations. When the tools
allowed by the current mode and tool policy exceed `mcp.dynamicLoad.threshold`
(default 50), the task initially attaches up to `mcp.dynamicLoad.initialK`
(default 30) ranked tools. Images-only tasks use the first distinct scoped
tools because there is no initial text to rank.

The selection is stored in task history. Missing or invalid selections are
initialized on demand; a valid empty selection remains initialized. Nonempty selections are checked against the current scope on each gated build;
selections with no available names are ranked again. Concurrent callers check
their own scope after the preceding selection completes. MCP names
used in conversation history since the last condensation are retained for
provider compatibility, so resumed tasks can require more than `initialK`
declarations. Current server, mode, and tool-policy restrictions still apply.

The first rank uses the latest text tagged `<user_message>`, or the task text when
no user text exists. Each new user message gets a supplemental rank of up to 7
unselected tools. Distinct messages with the same text each get a rank. Repeated
builds use the message position to skip a second rank. Tool results and environment details do not count as user
messages. Supplemental ranks stop after `mcp.dynamicLoad.searchTurns` (default 7)
user messages since the last summary. A value of 0 turns dynamic loading off.
A value of 1 keeps only the initial selection.
Supplemental ranks also stop at 60 attached tools (`MAX_ATTACHED_DURING_ROLLING`).
The `mcp_load` tool can attach more tools past this cap.
Recovered historical names count against the room for a supplemental rank.
History recovery can exceed this cap when provider compatibility requires it.

Condensation resets the selection. The next tool build ranks the full scope
again. Each reset increments `mcpToolSelectionEpoch`. The save replaces the
previous generation with an absent selection, so a reload also ranks again. Names used before the summary are not retained,
because the fresh-start history no longer sends their `tool_use` blocks.

Any change to the tools array, an append too, ends the provider prompt cache. The
search window limits that cost to one cache rewrite for each searched turn. Each
`mcp_load` call that attaches a new tool costs one more rewrite, at any turn. A
load that attaches nothing new costs none. Anthropic `defer_loading` with `tool_reference` results
can keep the prefix, but this design does not use them.
`docs/architecture/tla/McpToolSelectionLifecycle.tla` models these rules.

If saving fails, the task retains its in-memory selection and continues. Later
normal history saves retry persistence. Under the disk lock, a newer generation
replaces the old selection. Saves within a generation union their names. Saves
from an older generation cannot restore names after condensation.

The selection also saves the last ranked user-message index. A reload restores
that index, so it does not rank the same message again. A resume that adds user text
replaces the trailing message at the same index, so it clears the index. A resume
without new text keeps the index. Within a generation,
delayed saves keep the largest index. A reset clears the index, and a rank from
before that reset cannot commit. Invalid saved epochs and indices are treated
as absent.
Storage errors do not trigger API
stream retries.

The gate limits advertised definitions; it does not add an execution permission
boundary. Existing tool authorization still applies to calls by name.

The settings schema and extension-state round trip are implemented for
`threshold`, `initialK`, `searchTurns`, and `searchK`. The MCP settings panel
edits all four through the SettingsView `cachedState` and saves them with
`updateSettings`. The panel accepts a value only when the host schema accepts it.
`docs/architecture/tla/McpDynamicLoadSettings.tla` models this round trip.

## Loading more tools

A gated build also declares the native `mcp_load` tool when the effective tool
policy allows it. The model calls it with a
query when it needs an MCP tool that is not attached. `McpToolSelection.load`
ranks the unattached tools in the scope of the newest gated build and attaches up to
`mcp.dynamicLoad.searchK` (default 10) matches. The next build declares them. Attached
tools cannot take the slots of an unattached match. If no unattached tool matches,
the load ranks the whole scope, so the result names the attached matches.

The ranker counts each term of a server or tool name 3 times. This boost helps a
tool rank above tools that only mention its name, but it does not guarantee that
order. BM25 length normalization can still put a short description first. A query
word that contains `_` or `-` and equals a tool name gives priority to each tool
with that name. If two servers have that name, BM25 orders the two tools. A
qualified name such as `mcp--server--tool` or `mcp__server__tool` gives priority
to the tool of that server. A literal match ranks first. A match that treats `-`
and `_` as equal ranks next. Thus `mcp--my__server--search` puts `search` on the
server `my__server` above `server__search` on the server `my`. The query
`mcp__my__server__search` matches neither name literally, so BM25 orders the two
tools. The query `mcp--slack--search` also gives the lower priority to a tool
named `mcp__slack__search` on another server. A prose word such as `search` gets
no priority, even when a tool has that name.

A load ignores the search window and the 60-tool cap. Before #578, every scoped
tool was attached, so a load cannot attach more than the old behavior did. A load
does not count as a user message and does not move the ranked message index. A
repeated query ranks the tools that are still unattached, so it attaches the next
matches. It attaches nothing new and does not save only when no unattached tool
matches. Condensation removes loaded
tools with the rest of the selection. A load that starts or completes after a
condensation, before the next build, does not commit. A condensation during the
save of a load also discards the result. The result then tells the model to call
`mcp_load` again in its next request.

The next build intersects the selection with the current scope, so a load cannot
declare a tool that the mode or the tool policy removes. `mcp_load` is declared
only when the gate is on and the effective tool policy allows it. `disabledTools`
can disable it. The default build then omits it from `tools`. A build with
`includeAllToolsWithRestrictions` keeps the definition, but leaves `mcp_load` out
of `allowedFunctionNames`. When the gate is on, the policy allows `mcp_load`, and
every allowed MCP tool is attached, `mcp_load` stays declared. A call then lists
the matches as already attached. A call
when the gate is off does no harm, because that build declares every allowed MCP
tool. `docs/architecture/tla/McpToolSelectionLoadMC.tla`
checks that a load reaches the current topic at the cap and after the window.

## Tool status in the chat

Each gated build reports the MCP declarations that it sends and the number of
allowed MCP tools. `McpToolStatusTracker` keeps the result of the newest build.
The extension state sends it as `mcpToolStatus`. A `null` value hides the
indicator below the task header. The status is not saved, so it appears after the
first request of a resumed task. The chat hides old `too_many_tools_warning`
messages. `docs/architecture/tla/McpToolStatus.tla` models the update order.

## Selection and catalog boundaries

`Task` delegates selection state to `McpToolSelection`. The selection keeps saved
and historical names. A scope check derives whether ranking is needed; there is
no separate restore-validation flag. An empty scope does not initialize a new
empty selection. Storage failures retain the selection for a later normal save.

`getMcpToolCatalog` supplies declaration building, ranking documents, and
truncated-name lookup. It uses `McpHub.getServers()` for enabled servers and
project priority, then applies the mode's server allowlist, prompt enablement,
and first-entry canonical-name deduplication. Exact names win during lookup;
an altered separator must have one match. An unavailable truncated name produces
an error before dispatch. Execution policy checks still apply.

## TypeScript model checks

Run the focused selection and request-preparation checks with:

```sh
pnpm mcp-tools:model-check
```

They also run under `pnpm lifecycle:model-check` in the existing CI gate. Each
checker has an independent state space. They do not enlarge the delegation graph.

`scripts/check-mcp-tool-selection.ts` replays bounded schedules against the
production `McpToolSelection` class. Only ranking and save completion are
controlled by the harness. It explores two callers, two tools, five saved states,
and every pair of four scopes: 80 input scenarios. Calls, rank completions, and
save completions can interleave, with a depth bound of six and a 500-state budget
per scenario. Every state must preserve admitted names and a deliberate empty selection;
completed calls with a
matching query must have a live selection unless a saved empty selection was
intentional. A pending call must retain an enabled completion event. Calls cannot finish
while their save callback is pending.

Five named landmarks require a waiting caller with another scope, names retained
from both scopes, a deliberate empty selection, initialization deferred for an
empty scope, and reranking after all saved names leave scope. Four fault
injections must produce counterexamples: skip scope revalidation, share another
caller's promise, trim saved names, and stop awaiting a save. State-budget exhaustion, an unfinished
frontier, a stalled call, or an unreachable landmark fails the check. Failure
output includes the input, schedule, bounds, and observed production state.

The shared-store explorer in `scripts/check-task-store-concurrency.ts` checks MCP
attachment union using the production `computeHistoryDelta` and
`mergeHistoryDelta` functions. Four scenarios cover concurrent selections and
late empty snapshots, on one host and across two hosts. Each commit must retain
previously committed attachment names. Named landmarks require both selections
to survive and an empty snapshot to commit after another attachment.

`scripts/check-mcp-request-preparation.ts` is an independent bounded protocol for
manual, recovery, automatic, and normal API paths. It uses production
`nextRunState` cancellation latches. Preparation stages, request starts, and
summary commits are abstract effects; `Task.spec.ts` exercises their actual
wiring. Every stage must be reachable with no cancellation and with abort or
abandonment. Missing start or commit guards must produce counterexamples. The
bounds are eight events and 100 states per path.

Catalog lookup and setting defaults are not separate state machines.
`McpToolSelectionLifecycle.tla` checks the readers of `searchTurns`. Property
tests check the production code. `mcpCatalog.spec.ts` checks enabled servers, project priority,
mode scope, canonical collisions, and altered separators. The defaults test
checks pairs of valid and invalid inputs and repeated reads. Existing provider,
handler, parser-to-presenter, and real-filesystem tests cover their boundaries.

The [scope review](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2323#discussion_r4520330057)
and [catalog review](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2323#discussion_r4520330067)
are represented by production regressions. They fail on the old code, including
a waiting caller whose scope differs from the first caller's scope. The initial review found no new
default-value or persistence defect. A later review found a lost condensation
reset. `McpSelectionEpoch.tla` records that failure and the identical-message
ranking failure. The real-store restart test replays the persistence failure. Deliberately removing the
persistence union, changing a fallback, or removing cancellation guards fails
the corresponding production checks.

These checks establish bounded safety and reachability only. Ranking relevance,
filesystem lock behavior, provider streams, and Promise liveness remain outside
the model claims. Gemini can retain noncallable compatibility definitions;
callable names still enforce policy.
