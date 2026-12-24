---- MODULE TelemetryConsent ----
\* Sources are extension activation, webviewDidLaunch, the consent message, import, and resetState.
\* Sinks are TelemetryService.updateTelemetryState and TelemetryClient.updateTelemetryState.
\* Expected: reset and import can leave the host gate open without consent.
\* Failure: a reader enables capture without explicit consent and VS Code permission.
\* Failure: the webview SDK stays enabled after it receives a revocation.
\* Failure: the SDK uses an anonymous ID after consent returns.
\* PR 3185 supplied review items 1, 3, 5, 6, 9 and 11 add these boundaries.
\* Task recordToolUsage and recordMessageCount must exclude activity while capture is off.
\* PR 3185 supplied review item 10 adds this rule.
\* Each write models its completed state. The latest update can reach a representative open view.
\* The model covers consent changes between the initial webview state post and launch completion.
\* It abstracts transport delays and retries, storage failures, and PostHog remote settings.
\* Invariants are HostConsent, SdkConsent, SdkIdentity, NoOffActivity, and OtherViewsNotified.
\* Review ratchet for PR 3185. The supplied review was visible before this model.
\* Counts through follow-up: covered 0, added 10, gap 16. Review thread URLs were not supplied.
\* Items 1, 2, 3, 5, 6, 9, 10 and 11 add model checks.
\* Items 4, 12, 13 and 14 check test setup, event order in the handler, or UI wiring.
\* Items 7, 8, 15 through 22 concern wording or links. Tests and review cover these gaps.
\* Result: the fixed model passes with 720 states. Each of the ten fault configs fails.
\* Replay: the original reset fails the ClineProvider test before task shutdown.
\* The pinned PostHog SDK sent /flags/ after revocation and lost the device ID before the fix.
\* With the fix, the local transport recorded no requests after revocation and the ID returned.
\* Property cases cover startup defaults, revocation, import, launch order, broadcasts, and counts.
\* Cost: one module, eleven configs, and a bounded transport replay.
\* Gate: TLA_JAR=<jar> ./check.sh TelemetryConsent TelemetryBoundaryMC.
\* Follow-up review of PR 3185: a consent-only message triggers onboarding.
\* ConfiguredViewKeepsChat requires consent broadcasts to carry provider configuration.
\* The host test fails without that field. The webview test checks chat and onboarding.
\* Deliver models a view whose provider remains configured. Reset can separately remove it.
\* CI follow-up: load ClineProvider only when the handler sends a consent broadcast.
\* Gap: the test runner checks module imports. The consent state model omits module loading.
\* Follow-up review of PR 3185: a view can miss revocation after its first state post.
\* Launch must replace an enabled snapshot when consent was revoked during launch.
\* The handler test pauses after the first post, revokes consent, then completes launch.
\* Without the final post, the handler test receives only the enabled snapshot.
\* CI follow-up: task counters treat an uninitialized telemetry service as capture off.
\* Gap: Record models capture permission. The task suites check service initialization.
CONSTANTS IncludeProviderConfig, RefreshLaunchView
CONSTANTS ResetSync, ImportSync, OptOutSdk, RestoreId, ExplicitOptIn, ExcludeOffActivity, Broadcast, FreshLaunchRead
VARIABLES welcome, stored, vscode, host, received, receivedVs, sdk, identity, offActivity, sentOffActivity, published, launchRead, missedRevocation
vars == <<welcome, stored, vscode, host, received, receivedVs, sdk, identity, offActivity, sentOffActivity, published, launchRead, missedRevocation>>
Choices == {"missing", "unset", "enabled", "disabled"}
Allows(value, vs) == value = "enabled" /\ vs
Read(value, vs) == IF ExplicitOptIn THEN Allows(value, vs) ELSE value # "disabled" /\ vs

Init == /\ welcome = FALSE
        /\ stored \in Choices
        /\ vscode \in BOOLEAN
        /\ host = Read(stored, vscode)
        /\ received = "missing" /\ receivedVs = FALSE
        /\ sdk = FALSE /\ identity = "none"
        /\ offActivity = FALSE /\ sentOffActivity = FALSE
        /\ published = <<stored, vscode>>
        /\ launchRead = "none"
        /\ missedRevocation = FALSE

Apply(value, vs, sync) ==
    /\ stored' = value /\ vscode' = vs
    /\ host' = IF sync THEN Read(value, vs) ELSE host
    /\ published' = IF Broadcast THEN <<value, vs>> ELSE published
    /\ missedRevocation' = (missedRevocation \/ (launchRead = "enabled" /\ vscode /\ ~Allows(value, vs)))
    /\ UNCHANGED <<welcome, received, receivedVs, sdk, identity, offActivity, sentOffActivity, launchRead>>

Reset == Apply("missing", vscode, ResetSync)
Import == \E value \in Choices \ {"missing"} : Apply(value, vscode, ImportSync)
Choice == \E value \in Choices \ {"missing"} : Apply(value, vscode, TRUE)
\* PR 3185 review item 2. A launch that began before decline must read the current choice.
BeginLaunch ==
    /\ launchRead = "none"
    /\ launchRead' = stored
    /\ UNCHANGED missedRevocation
    /\ UNCHANGED <<welcome, stored, vscode, host, received, receivedVs, sdk, identity, offActivity, sentOffActivity, published>>

Launch ==
    /\ launchRead # "none"
    /\ host' = Read(IF FreshLaunchRead THEN stored ELSE launchRead, vscode)
    /\ launchRead' = "none"
    /\ missedRevocation' = (missedRevocation /\ ~RefreshLaunchView)
    /\ UNCHANGED <<welcome, stored, vscode, received, receivedVs, sdk, identity, offActivity, sentOffActivity, published>>

Toggle == Apply(stored, ~vscode, TRUE)

Deliver ==
    LET enabled == Allows(published[1], published[2]) IN
    /\ received' = published[1] /\ receivedVs' = published[2]
    /\ sdk' = IF enabled THEN TRUE ELSE sdk /\ ~OptOutSdk
    /\ identity' = IF enabled THEN
                      IF RestoreId \/ identity = "none" THEN "device" ELSE identity
                   ELSE IF identity = "none" THEN "none" ELSE "anonymous"
    /\ welcome' = ~IncludeProviderConfig
    /\ UNCHANGED <<stored, vscode, host, offActivity, sentOffActivity, published, launchRead, missedRevocation>>

Record ==
    /\ ~host
    /\ offActivity' = (offActivity \/ ~ExcludeOffActivity)
    /\ UNCHANGED <<welcome, stored, vscode, host, received, receivedVs, sdk, identity, sentOffActivity, published, launchRead, missedRevocation>>

Flush ==
    /\ host
    /\ sentOffActivity' = (sentOffActivity \/ offActivity)
    /\ offActivity' = FALSE
    /\ UNCHANGED <<welcome, stored, vscode, host, received, receivedVs, sdk, identity, published, launchRead, missedRevocation>>

Next == Reset \/ Import \/ Choice \/ BeginLaunch \/ Launch \/ Toggle \/ Deliver \/ Record \/ Flush
Spec == Init /\ [][Next]_vars
HostConsent == host = Allows(stored, vscode)
SdkConsent == sdk = Allows(received, receivedVs)
SdkIdentity == sdk => identity = "device"
NoOffActivity == ~sentOffActivity
OtherViewsNotified == published = <<stored, vscode>>
ConfiguredViewKeepsChat == ~welcome
LaunchViewGetsRevocation == launchRead = "none" => ~missedRevocation
====
