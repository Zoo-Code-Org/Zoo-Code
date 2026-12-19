---- MODULE VisualFontReadiness ----
(* PR #3041. Source: Requesty.visual.tsx font readiness check.
   Sink: the committed Requesty screenshot baseline.
   Failure: a missing icon font is accepted as a valid baseline.
   Expected: document.fonts.ready alone accepts a failed font load.
   Invariant: a captured baseline has a loaded, matching icon font.
   The browser font loader is an oracle. This model checks the test gate,
   not rendering or Vite access policy. The real Playwright test is the replay.
   Cost: about 5 minutes. Findings: the earlier generation log has a blocked
   codicon.ttf request. CI shows the icon; the local baseline omits it.
   Ratchet: 1 added, 0 covered, 0 gap. Base passes; ReadyOnly must fail.
   Property: all eight Requesty visual cases require a loaded codicon face.
*)
EXTENDS TLC
CONSTANT ReadyOnly
VARIABLE captured, matched, loaded
vars == <<captured, matched, loaded>>
Init == /\ captured = FALSE
        /\ matched \in BOOLEAN
        /\ loaded \in BOOLEAN
Capture == /\ ~captured
           /\ (ReadyOnly \/ (matched /\ loaded))
           /\ captured' = TRUE
           /\ UNCHANGED <<matched, loaded>>
Spec == Init /\ [][Capture]_vars
LoadedFontRequired == captured => (matched /\ loaded)
====
