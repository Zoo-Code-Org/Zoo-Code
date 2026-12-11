import fs from "node:fs"

const data = JSON.parse(fs.readFileSync(new URL("./runner-data.json", import.meta.url), "utf8"))
if (data.failure === "bundle") {
	console.error("fixture bundle failure")
	process.exit(2)
}
fs.writeFileSync(new URL("./bundle-ready", import.meta.url), "ready")
