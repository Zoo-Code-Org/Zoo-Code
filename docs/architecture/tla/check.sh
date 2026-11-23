#!/usr/bin/env bash
# Runs every TLC config here. Spec.cfg must pass. Each Spec.Variant.cfg must fail.
# Usage: TLA_JAR=/path/to/tla2tools.jar ./check.sh Spec [Spec ...]
#        TLA_JAR=/path/to/tla2tools.jar ./check.sh all   (every spec, for a release or a change to this script)
set -u
cd "$(dirname "$0")"
: "${TLA_JAR:?set TLA_JAR to the tla2tools.jar path}"
meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT
[ $# -gt 0 ] || { echo "name a spec, or use: all"; exit 2; }
specs="$*"
all=0
[ "$specs" != all ] || { all=1; specs=$(ls *.tla | sed 's/\.tla$//'); }
bad=0
for spec in $specs; do
	[ -f "$spec.tla" ] || { echo "WRONG $spec.tla is missing"; bad=1; continue; }
	if [ ! -f "$spec.cfg" ]; then
		# A helper module has no configs. Under "all" it is not an error.
		if [ $all = 1 ] && ! ls "$spec".*.cfg >/dev/null 2>&1; then continue; fi
		echo "WRONG $spec.cfg is missing"; bad=1; continue
	fi
	# The configs check SpecMC.tla when it exists. It holds the model-checking settings.
	module=$spec.tla
	[ ! -f "${spec}MC.tla" ] || module=${spec}MC.tla
	for cfg in "$spec".cfg "$spec".*.cfg; do
		[ -f "$cfg" ] || continue
		want=pass
		[ "$cfg" = "$spec.cfg" ] || want=fail
		java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -noGenerateSpecTE -metadir "$(mktemp -d -p "$meta")/s" -config "$cfg" "$module" >"$meta/out" 2>&1
		got=unknown
		grep -q "No error has been found" "$meta/out" && got=pass
		grep -Eq 'violated|Assumption .* is false|Error: The invariant of .* is equal to FALSE' "$meta/out" && got=fail
		states=$(grep -o '[0-9,]* distinct states found' "$meta/out" | head -1)
		if [ "$got" = "$want" ]; then echo "ok    $cfg ($want, $states)"; else echo "WRONG $cfg (want $want, got $got)"; bad=1; fi
	done
done
exit $bad
