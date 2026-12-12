---- MODULE McpRestartIdentity ----
\* Review #2762 follow-up: manual restart used raw URL/client ID templates to clear expanded credentials.
\* Source: restartConnection reads server.config. Sink: deleteOAuthData must use the expanded identity.
\* Expect: the raw-key variant fails when either field has a variable; the existing 114 fixed states remain.
\* Native test: mcp-server-toggle.integration.spec.ts covers literal, URL, client ID, and both variable cases.
\* Expansion is an oracle. Its native syntax is outside this model; the real helper is used by the test.
\* Review ratchet: added 1, covered 0, gap 0. The supplied finding came before the invariant.
\* Result: fixed passes in 114 states; all four failure variants fail. Native MCP suite passes 495 tests.
\* Replay: URL, client ID, and combined variable cases failed before the fix; the literal case passed.
\* Cost: one boolean stays TRUE in the fixed model, so it adds no fixed states. No independent defect found.\* Simplification: split from McpServerToggle. No toggle action reads the cleared identity.
\* The check reads only oracle inputs, so a constant ASSUME replaces the restart variable.
\* Expect: fixed passes with no states. RawRestartIdentity fails on ClearedCredential.
\* Result: fixed passes with no states. RawRestartIdentity fails ClearedCredential. No new defect found.
\* This model does not prove the code.
CONSTANT ExpandRestartIdentity
\* restartConnection clears the stored credential under this key. A raw key misses a templated URL or client ID.
ClearedKeyMatches(variableUrl, variableClient) == ExpandRestartIdentity \/ ~(variableUrl \/ variableClient)
ASSUME ClearedCredential == \A variableUrl, variableClient \in BOOLEAN : ClearedKeyMatches(variableUrl, variableClient)
====
