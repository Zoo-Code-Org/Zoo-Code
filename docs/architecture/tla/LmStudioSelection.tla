---- MODULE LmStudioSelection ----
\* PR #2170 round counts: 0 covered, 4 added (1–3, 7), and 7 gaps (8–12, 15, 18).
\* Gaps cover diagnostics, error classification and an unused export. Tests and review check those.
\* Sources: getLMStudioModels, forceFullModelDetailsLoad and requestLmStudioModels.
\* Sinks: useLmStudioModels, ModelPicker, model context limits and the preparation error.
\* Failure: an alias loses its metadata or appears in the model picker.
\* Failure: a nonempty native catalog miss reaches task startup without a prompt to reselect.
\* Follow-up: added a check for an empty selection. Expect NoEmptyGuard to prompt and fail.
\* Failure: a v0 model uses the capacity of the file when the server reports its loaded limit.
\* Expect: the unfixed alias, missing-selection and context paths fail their invariants.
\* HTTP parsing is an oracle. Inputs describe supported catalog results.
\* Result: Code holds in 16 states. All five variants violate an invariant.
\* Replay tests: lmstudio.test.ts, webviewMessageHandler.spec.ts and useLmStudioModels.spec.ts.
\* Electron smoke: electron.visual.ts checks the saved alias context and native-miss notification.
\* Replay: the unfixed runtime rejects both the empty string and an absent selection.
\* Cost: this model and its variants take under 10 seconds to check.
CONSTANT Mode
VARIABLES input, result
vars == <<input, result>>

Init == /\ input \in {"nativeKey", "nativeAlias", "failedAlias", "nativeMissing", "noSelection",
                       "legacyLoaded", "legacyMax", "legacyMissing"}
        /\ result = "pending"

Resolve ==
    /\ result = "pending"
    /\ result' =
        CASE input = "nativeKey" -> "listed"
          [] input = "nativeAlias" -> IF Mode = "DropAlias" THEN "defaults" ELSE "alias"
          [] input = "failedAlias" -> IF Mode = "ClearAlias" THEN "defaults" ELSE "alias"
          [] input = "nativeMissing" -> IF Mode = "SilentMiss" THEN "defaults" ELSE "reselect"
          [] input = "noSelection" -> IF Mode = "NoEmptyGuard" THEN "reselect" ELSE "skip"
          [] input = "legacyLoaded" -> IF Mode = "UseMax" THEN "8192" ELSE "2048"
          [] input = "legacyMax" -> "8192"
          [] OTHER -> "defaults"
    /\ UNCHANGED input

Spec == Init /\ [][Resolve]_vars
AliasesStayHidden == result # "pending" /\ input \in {"nativeAlias", "failedAlias"} => result = "alias"
NativeMissReselects == result # "pending" /\ input = "nativeMissing" => result = "reselect"
LegacyUsesLoaded == result # "pending" /\ input = "legacyLoaded" => result = "2048"
EmptySelectionSkips == result # "pending" /\ input = "noSelection" => result = "skip"
====
