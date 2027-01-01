---- MODULE MoveSourceRemovalMC ----
\* Model-checking settings for MoveSourceRemoval. One operator per non-default Mode.
EXTENDS MoveSourceRemoval
NoCheckMode == "NoCheck"
InterloperMode == "Interloper"
RemoveFirstMode == "RemoveFirst"
SilentReportMode == "SilentReport"
TokenlessMode == "Tokenless"
BadProbeMode == "BadProbe"
BlindAsSameMode == "BlindAsSame"
====
