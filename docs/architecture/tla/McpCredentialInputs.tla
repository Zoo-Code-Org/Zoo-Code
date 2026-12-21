---- MODULE McpCredentialInputs ----
\* Split from McpCredentialOwnership. That header keeps the review history for both modules.
\* Source: refresh registration and issuer discovery. Sink: refresh request, credential delete, and log.
\* Failure: refresh mixes registrations, or stale discovery deletes current data.
\* Failure: discovery uses unsafe transport, or an issuer mismatch has no log.
\* Invariants: BoundRegistration, KeepCredential, SafeDiscovery, ReportMismatch.
\* Property tests: McpOAuthClientProvider.spec.ts and utils/__tests__/oauth.spec.ts.
\* Simplification: these checks read no state, so each is a constant ASSUME (github.com/aidenybai/tla-ts/pull/484).
\* Expect: fixed passes with 0 states. Each of the four variants fails only its own assumption.
\* Result: fixed passes with 0 states. Each variant fails only its target assumption when checked alone. No new defect found.
CONSTANTS BindRegistration, KeepMismatch, GuardIssuer, LogMismatch

\* A refresh can change the stored registration. The refresh must use one complete registration.
ASSUME BoundRegistration == \A changed \in BOOLEAN : changed => BindRegistration
\* Discovery can report another issuer, and its transport can be unsafe.
ASSUME KeepCredential == \A mismatch \in BOOLEAN : mismatch => KeepMismatch
ASSUME SafeDiscovery == \A secure \in BOOLEAN : ~secure => GuardIssuer
ASSUME ReportMismatch == \A mismatch \in BOOLEAN : mismatch => LogMismatch
====
