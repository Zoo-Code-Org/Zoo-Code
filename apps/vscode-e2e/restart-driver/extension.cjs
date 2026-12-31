exports.activate = async () => {
	if (process.env.E2E_SCENARIO === "provider-headers-restart") {
		try {
			await require("../out/suite/provider-headers-restart.test").run()
		} catch (error) {
			console.error("[provider-headers-restart] Driver failed", error)
			await require("vscode").commands.executeCommand("workbench.action.quit")
		}
	}
}
