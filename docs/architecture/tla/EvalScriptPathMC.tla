---- MODULE EvalScriptPathMC ----
EXTENDS EvalScriptPath
Enabled == TRUE
Disabled == FALSE
MCPaths == { [original |-> "/tmp/Zoo/code.mjs", encoded |-> "/tmp/Zoo/code.mjs"],
             [original |-> "/tmp/Zoo Code/code.mjs", encoded |-> "/tmp/Zoo%20Code/code.mjs"],
             [original |-> "/tmp/Zoo%Code/code.mjs", encoded |-> "/tmp/Zoo%25Code/code.mjs"] }
====
