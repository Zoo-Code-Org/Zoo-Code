---- MODULE WorktreeIncludeWriteMC ----
(* Two creators are enough to expose a lost exclusive-create guard. *)
EXTENDS WorktreeIncludeWrite
BoundedActors == {1, 2}
BoundedPlatforms == {"posix", "windows"}
BoundedKinds == {"absent", "file", "directory", "dangling"}
====
