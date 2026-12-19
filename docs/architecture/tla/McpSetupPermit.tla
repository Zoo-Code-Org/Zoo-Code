---- MODULE McpSetupPermit ----
\* Split from McpConnectionOwnership: no ownership action reads or changes the setup permit.
\* Source: a cancel cleanup invalidates the reconnect setup permit. Sink: setup publishes its connection.
\* Failure: setup publishes a connection after its cancellation.
\* Invariant: NoLateSetup. Finding: the ownership refactor needs cancellation to invalidate this permit.
\* Runtime sabotage: missing setup cancellation fails one test. Ratchet counts stay in McpConnectionOwnership.
\* Simplification: cancel can come before or after publish, so the permit at publish is any value.
\* Expect: fixed passes and LateSetup fails.
\* Result: fixed passes with 0 states. LateSetup fails the NoLateSetup assumption. Cost: one agent.
CONSTANT GuardSetup
ASSUME NoLateSetup == \A permit \in BOOLEAN : permit \/ GuardSetup
====
