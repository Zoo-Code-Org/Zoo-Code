exports.activate = async () => {
	if (process.env.E2E_SCENARIO === "provider-headers-restart") {
		await require("../out/suite/provider-headers-restart.test").run()
	}
}
