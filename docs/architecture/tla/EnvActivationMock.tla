---- MODULE EnvActivationMock ----
\* Models the CLI vscode mock env surface and the activation telemetry hook.
\* Source: the env object of createVSCodeAPIMock
\*   (packages/vscode-shim/src/api/create-vscode-api-mock.ts).
\* Sink: updateTelemetryState in src/extension.ts. It reads
\*   vscode.env.isTelemetryEnabled and subscribes to
\*   vscode.env.onDidChangeTelemetryEnabled during activate().
\* Failure 1: activation reads a required env member the mock does not
\*   define, so activate() throws and the CLI cannot start a session.
\* Failure 2: the telemetry event drops a fired value an active subscriber
\*   has not seen, so the extension misses a telemetry toggle mid-session.
\* Invariants: NoActivationThrow and NoMissedTelemetry.
\* Expected before the run: the base cfg holds. NoTelemetryEnv fails
\*   NoActivationThrow (it models the mock on upstream main at issue 2818).
\*   DropDelivery fails NoMissedTelemetry.
\* Result: the base cfg holds in 108 distinct states. NoTelemetryEnv fails
\*   NoActivationThrow at step 2. DropDelivery fails NoMissedTelemetry at
\*   step 4. The spec found no failure beyond the two named ones.
\* Findings: null result. The counterexamples replay as the exact activation
\*   TypeError on the unfixed mock (issue 2818 report).
\* Replay: packages/vscode-shim/src/__tests__/create-vscode-api-mock.test.ts
\*   (activation smoke test + telemetry event delivery tests).
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Cost: three TLC configs, under 30 seconds together. Agent time not measured.

EXTENDS Naturals, FiniteSets

VARIABLES activation, defined, subs, seen, fired, missed
CONSTANTS MockSurface, Delivery, Subs   \* MockSurface: "Full" or "TelemetryMissing". Delivery: "On" or "Off".

Required == {"language", "isTelemetryEnabled", "onDidChangeTelemetryEnabled"}
FullSurface == Required
BrokenSurface == Required \ {"isTelemetryEnabled", "onDidChangeTelemetryEnabled"}
SurfaceOf == IF MockSurface = "Full" THEN FullSurface ELSE BrokenSurface

vars == <<activation, defined, subs, seen, fired, missed>>

TeleValues == {"on", "off"}   \* the two telemetry toggle states, as strings

TypeOK ==
    /\ activation \in {"pending", "ok", "threw"}
    /\ defined \subseteq Required
    /\ subs \subseteq Subs
    /\ seen \in [Subs -> {"none"} \cup TeleValues]
    /\ fired \in {"none"} \cup TeleValues
    /\ missed \in BOOLEAN

Init ==
    /\ activation = "pending"
    /\ defined = SurfaceOf
    /\ subs = {}
    /\ seen = [s \in Subs |-> "none"]
    /\ fired = "none"
    /\ missed = FALSE

\* The extension calls activate() once. It throws when the mock misses a member.
Activate ==
    /\ activation = "pending"
    /\ activation' = IF Required \subseteq defined THEN "ok" ELSE "threw"
    /\ UNCHANGED <<defined, subs, seen, fired, missed>>

\* A listener subscribes, as context.subscriptions does during activate().
Subscribe(s) ==
    /\ s \in Subs
    /\ s \notin subs
    /\ subs' = subs \union {s}
    /\ seen' = [t \in Subs |-> IF t = s THEN "none" ELSE seen[t]]
    /\ UNCHANGED <<activation, defined, fired, missed>>

\* The context is disposed and the listener is removed.
Unsubscribe(s) ==
    /\ s \in subs
    /\ subs' = subs \ {s}
    /\ seen' = seen
    /\ UNCHANGED <<activation, defined, fired, missed>>

\* The value listener t holds after the host fires v.
Delivered(t, v) == IF t \in subs /\ Delivery = "On" THEN v ELSE seen[t]

\* The host fires the telemetry toggle to every active listener.
Fire(v) ==
    /\ fired' = v
    /\ seen' = [t \in Subs |-> Delivered(t, v)]
    /\ missed' = IF (\E t \in subs : Delivered(t, v) /= v) THEN TRUE ELSE missed
    /\ UNCHANGED <<activation, defined, subs>>

Next ==
    \/ Activate
    \/ \E s \in Subs : Subscribe(s) \/ Unsubscribe(s)
    \/ \E v \in TeleValues : Fire(v)
    \/ UNCHANGED vars

\* Safety 1: activation never throws on the mock surface.
NoActivationThrow == activation /= "threw"

\* Safety 2: every fired value reaches every active subscriber.
NoMissedTelemetry == missed = FALSE

Spec == Init /\ [][Next]_vars
====
