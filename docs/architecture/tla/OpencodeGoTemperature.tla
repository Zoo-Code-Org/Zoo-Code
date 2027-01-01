---- MODULE OpencodeGoTemperature ----
\* Source: resolveModel supplies the capability flag and resolved temperature.
\* Sink: createMessage and completePrompt send the chat.completions.create body.
\* Failure: a request sends temperature when the model or router disables it.
\* Failure: a request drops or changes temperature when both checks allow it.
\* Expected: the old code sends temperature when the registry flag is false.
\* Invariants: OmitUnsupported omits the field. KeepSupported keeps its value.
\* Replay on PR #3220: both M4 tests sent the saved temperature before the fix.
\* Both Flash tests kept the saved value. All four pass with the guard.
\* Review of PR #3232: covered 1 (finding 1), added 0, gap 6 (findings 2–7).
\* The gaps concern comments, release files, PR metadata, or image input.
\* Result: 36 states pass. Removing either guard fails OmitUnsupported.
\* Dropping all temperature fields fails KeepSupported. No new failures found.
\* Cost: about five minutes to write and check. TLC takes about two seconds.
CONSTANT UnguardedPaths, DropTemperature
VARIABLE input

Paths == {"stream", "completion"}
Inputs == [path : Paths, capability : {"false", "true", "unset"},
           routerAllows : BOOLEAN, saved : {"unset", "zero", "custom"}]
ResolvedTemperature == IF input.saved = "unset" THEN "zero" ELSE input.saved
Allowed == input.routerAllows /\ input.capability # "false"
SendsTemperature == ~DropTemperature /\
                    input.routerAllows /\
                    (input.capability # "false" \/ input.path \in UnguardedPaths)
Body == [field \in (IF SendsTemperature THEN {"temperature"} ELSE {}) |->
         ResolvedTemperature]

Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input

OmitUnsupported == ~Allowed => "temperature" \notin DOMAIN Body
KeepSupported == Allowed => IF "temperature" \in DOMAIN Body
                            THEN Body["temperature"] = ResolvedTemperature
                            ELSE FALSE
====
