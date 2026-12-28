---- MODULE McpSettingsEntryPoints ----
\* Sources: updateSettings, McpHub constructor, openProjectMcpSettings, and registration.
\* Sinks: Hub reads, watcher apply, safeWriteJson, user messages, and SDK transport creation.
\* Failures: refresh reads an old switch; startup wins over an edit; create loses a competing file.
\* Failures: rejected writes stay silent; unsafe registration reaches the SDK fallback.
\* Invariants are the opposite of these failures. Review #2762 at a39023af2f supplied them first.
\* Expect: each failure variant fails. No independent defect is expected.
\* Review ratchet: added 5 (#1, #2, #7, #8, #9), covered 0, gap 11.
\* Gaps: #3 and #15-16 concern process and text. #4-6 and #10-14 need native tests or text checks.
\* Parsing, I/O, and registration outcomes are oracles. No parser is copied into the model.
\* The queue orders startup before a watcher that arrives after the initial read.
\* Result: fixed passes in 16 states. All five failure variants fail. No independent model defect was found.
\* Replay: both switch values fail before the fix. Startup, create, and unsafe fallback mutations fail native tests.
\* Earlier native replay rejected identity and rediscovery-reconnect mutations. It missed the connect-time entry.
\* Native replay required an error row when unsafe registration stops before transport creation.
\* Cost: one agent, about 13 minutes for the review fixes. No individual thread URLs were supplied.
\* Simplification: six independent histories share phase and value variables, without a cross-product.
\* Native tests: webviewMessageHandler.spec.ts and mcp-server-toggle.integration.spec.ts check ordering and errors.
\* Native tests: mcp-oauth-ownership.integration.spec.ts checks URL templates and the unsafe fallback.
\* This model checks source-to-sink order. It does not prove the code.
\* Refactor expectation: one error helper preserves VisibleFailure and each action's diagnostic text.
\* Direct initializeMcpServers calls must retain the same source queue and startup ordering.
\* Sources: refactoring.com/catalog/extractFunction.html and refactoring.com/catalog/inlineFunction.html.
\* Refactor result: fixed passes in 16 states and all five failure variants fail. Native suites pass 337 tests.
\* Cost: one shared error helper and two removed forwarding methods. No new defect was found.
\* Review follow-up: covered 0, added 0, gap 2 for the stale provider assertion and missing connect-time retry test.
\* The model has no native variable expansion or mock-call oracle. Keep both checks in native tests.
\* Expect: a stale rejected token exhausts retries without replacing the raw URL template in the row.
\* The exact sabotage passes configInjected to _initiateOAuthFlow from connectToServer.
\* The unsafe diagnostic now says "Unsafe OAuth endpoint" for both token and registration requests.
\* Follow-up result: the exact connect-time mutation fails the raw-template assertion after token retry exhaustion.
\* Restored code passes 5,122 tests in 164 related files, including ClineProvider.spec.ts. Types, lint, and format pass.
\* The fixed model passes in 16 states and all five failure configs fail. No independent model defect was found.
\* Cost: one agent, about four minutes. The standalone writer-model reduction is saved outside this PR worktree.
\* Review follow-up: covered 2 by LatestApply and KeepCreated; gap 1 for exact notification counts.
\* Expect: native replay rejects a project reload that bypasses the source queue.
\* Default creation now returns SKIP_JSON_WRITE for a parsed existing file, preserving its bytes and metadata.
\* Gap: the merge API gives null for both absent and malformed files. It cannot distinguish that narrow create race.
\* Result: 620 focused tests pass. The exact project queue-bypass mutation fails the pending-apply assertion.
\* Fixed model passes in 16 states; all five failure configs fail. No independent model defect was found.
\* Cost: one agent, three narrow changes. Required audit notes remain under this folder's AGENTS.md.
EXTENDS Naturals
CONSTANTS SaveFirst, QueueStartup, MergeCreate, ReportFailure, StopUnsafe
VARIABLES scenario, phase, stored, observed
vars == <<scenario, phase, stored, observed>>
Init == /\ scenario \in {"switch", "startup", "create", "reject", "unsafe", "safe"}
        /\ phase = "start" /\ stored = "old" /\ observed = "none"
\* New and old stand for either requested Boolean and its opposite.
Save == /\ scenario = "switch"
        /\ phase = IF SaveFirst THEN "start" ELSE "read"
        /\ stored' = "new" /\ phase' = IF SaveFirst THEN "saved" ELSE "done"
        /\ UNCHANGED <<scenario, observed>>
Refresh == /\ scenario = "switch"
           /\ phase = IF SaveFirst THEN "saved" ELSE "start"
           /\ observed' = stored /\ phase' = IF SaveFirst THEN "done" ELSE "read"
           /\ UNCHANGED <<scenario, stored>>
ReadStartup == /\ scenario = "startup" /\ phase = "start" /\ phase' = "read"
               /\ UNCHANGED <<scenario, stored, observed>>
Watcher == /\ scenario = "startup"
           /\ phase = IF QueueStartup THEN "loaded" ELSE "read"
           /\ observed' = "new" /\ stored' = "new"
           /\ phase' = IF QueueStartup THEN "done" ELSE "watched"
           /\ UNCHANGED scenario
FinishStartup == /\ scenario = "startup"
                 /\ phase = IF QueueStartup THEN "read" ELSE "watched"
                 /\ observed' = "old" /\ phase' = IF QueueStartup THEN "loaded" ELSE "done"
                 /\ UNCHANGED <<scenario, stored>>
OtherWriter == /\ scenario = "create" /\ phase = "start"
               /\ stored' = "existing" /\ phase' = "created"
               /\ UNCHANGED <<scenario, observed>>
Create == /\ scenario = "create" /\ phase = "created" /\ phase' = "done"
          /\ stored' = IF MergeCreate THEN stored ELSE "empty"
          /\ UNCHANGED <<scenario, observed>>
Reject == /\ scenario = "reject" /\ phase = "start" /\ phase' = "done"
          /\ observed' = IF ReportFailure THEN "message" ELSE "none"
          /\ UNCHANGED <<scenario, stored>>
Registration == /\ scenario \in {"unsafe", "safe"} /\ phase = "start"
                /\ phase' = "done"
                /\ observed' = IF scenario = "unsafe" /\ StopUnsafe THEN "stopped" ELSE "SDK"
                /\ UNCHANGED <<scenario, stored>>
Next == Save \/ Refresh \/ ReadStartup \/ Watcher \/ FinishStartup \/ OtherWriter \/ Create \/ Reject \/ Registration
Spec == Init /\ [][Next]_vars
CurrentSwitch == scenario = "switch" /\ phase = "done" => observed = stored
LatestApply == scenario = "startup" /\ phase = "done" => observed = stored
KeepCreated == scenario = "create" /\ phase = "done" => stored = "existing"
VisibleFailure == scenario = "reject" /\ phase = "done" => observed = "message"
NoUnsafeFallback == scenario = "unsafe" /\ phase = "done" => observed = "stopped"
SafeFallback == scenario = "safe" /\ phase = "done" => observed = "SDK"
====
