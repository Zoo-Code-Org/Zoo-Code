import path from "path"

export function replayEnvironment(parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {}
	for (const name of [
		"PATH",
		"DISPLAY",
		"XAUTHORITY",
		"LANG",
		"LC_ALL",
		"SYSTEMROOT",
		"WINDIR",
		"TMP",
		"TEMP",
		"TMPDIR",
	])
		if (parent[name] !== undefined) environment[name] = parent[name]
	return {
		...environment,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
	}
}
