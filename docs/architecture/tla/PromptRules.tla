---- MODULE PromptRules ----
\* Source: getRulesSection(cwd, settings, policy). Sink: the RULES prompt text.
\* Failure: RULES repeats the base path or loses directory guidance.
\* Invariants: SingleBasePath and DirectoryGuidance preserve these requirements.
\* Expect: the old template repeats the path with and without command tools.
\* Oracle: other prompt text and shell notes do not affect directory references.
\* Result: Fixed holds in six states. Old fails SingleBasePath. NoPath and NoCd fail DirectoryGuidance.
\* Replay: all 24 initial path/shell/policy cases failed on the old code. Eighteen realistic cases now pass.
\* False alarm: a root path substring also matches bash/zsh. The test domain uses distinct project paths.
\* Findings: the reported duplication reproduced. No new defect was found. This model does not check code.
\* Cost: about 12 minutes of agent work. Four TLC runs took under three seconds in total.
\* CI follow-up: PR 2985 retained two old-text assertions. Updated both and checked SingleBasePath at that call site.
\* Review: 1 covered, 0 added, 0 gap. The model already covers the single-path requirement.
EXTENDS Naturals
CONSTANT Variant
VARIABLES command, shell
vars == <<command, shell>>
Init == /\ command \in BOOLEAN
        /\ shell \in {"unix", "powershell", "cmd"}
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars
BasePathCount == IF Variant = "Old" THEN IF command THEN 5 ELSE 2 ELSE 1
PathParameter == Variant # "NoPath"
RelativePaths == TRUE
TerminalDirectory == command
CommandDirectory == command /\ Variant # "NoCd"
ChainOperator == IF shell = "powershell" THEN ";" ELSE "&&"
SingleBasePath == BasePathCount = 1
DirectoryGuidance == /\ RelativePaths /\ PathParameter
                     /\ (command => TerminalDirectory /\ CommandDirectory)
                     /\ (command => ChainOperator = IF shell = "powershell" THEN ";" ELSE "&&")
====
