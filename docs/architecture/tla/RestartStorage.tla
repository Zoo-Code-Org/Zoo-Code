-------------------------- MODULE RestartStorage --------------------------
EXTENDS TLC
(***************************************************************************
Source: runRestartScenario, installed test driver and suite.run initialization.
Sink: provider state asserted before configuration in the restarted host.
Failure: extension-test mode keeps secrets only in memory across a restart.
Failure: verify setup recreates a provider before it checks restored values.
Expected: expose both false persistence and setup that can hide a missing record.
Source evidence: VS Code 1.100 StorageMainService.getStorageOptions uses memory
when extensionTestsLocationURI is set. The real CI #3095 restart failed here.
Source: https://github.com/microsoft/vscode/blob/1.100.0/src/vs/platform/storage/electron-main/storageMainService.ts
The installed driver uses normal storage. Encryption and OS shutdown are oracles.
Authored after the CI failure and harness fix. Cost: one finite model and real replay.
Review ratchet #3095: covered 0, added 2, gap 2 (keyring availability and OS refusal).
TLC: base 4 states; setup-first and test-mode faults fail at 4 and 3 states.
Real two-host restart and four-host driver replays passed. The model does not prove the harness or filesystem durability.
***************************************************************************)
CONSTANT Fault
VARIABLES phase, durable, loaded, configured
vars == <<phase, durable, loaded, configured>>
Init == /\ phase = "create" /\ durable = FALSE /\ loaded = FALSE /\ configured = FALSE
Store == /\ phase = "create" /\ durable' = (Fault # "testMode") /\ phase' = "closed"
         /\ UNCHANGED <<loaded, configured>>
Restart == /\ phase = "closed" /\ phase' = "verify" /\ loaded' = durable
           /\ UNCHANGED <<durable, configured>>
Check == /\ phase = "verify" /\ phase' = "checked"
         /\ configured' = (Fault = "setupFirst")
         /\ loaded' = IF Fault = "setupFirst" THEN TRUE ELSE loaded
         /\ UNCHANGED durable
Next == Store \/ Restart \/ Check
RecordSurvives == phase \notin {"verify", "checked"} \/ loaded
CheckBeforeSetup == ~configured
Spec == Init /\ [][Next]_vars
=============================================================================
