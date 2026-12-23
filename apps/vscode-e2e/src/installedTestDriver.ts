import * as fs from "node:fs/promises"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

/** Install disposable test fixtures without extensionTestsPath, which disables application storage. */
export async function installTestDriver(options: {
	extensions: string
	name: string
	module: string
	extensionPath: string
	extensionVersion: string
}) {
	const id = `zoo-code-test.${options.name}`
	const driver = path.join(options.extensions, id)
	const location = (directory: string) => ({
		$mid: 1,
		scheme: "file",
		path: decodeURIComponent(pathToFileURL(directory).pathname),
	})
	await fs.mkdir(driver, { recursive: true })
	// These JSON files are disposable fixtures in the coordinator's owned directory.
	await fs.writeFile(
		path.join(driver, "package.json"),
		JSON.stringify({
			name: options.name,
			publisher: "zoo-code-test",
			version: "0.0.1",
			engines: { vscode: "^1.100.0" },
			main: "./extension.cjs",
			activationEvents: ["onStartupFinished"],
			extensionDependencies: ["ZooCodeOrganization.zoo-code"],
		}),
	)
	await fs.writeFile(path.join(driver, "extension.cjs"), `module.exports=require(${JSON.stringify(options.module)});`)
	await fs.writeFile(
		path.join(options.extensions, "extensions.json"),
		JSON.stringify([
			{
				identifier: { id },
				version: "0.0.1",
				location: location(driver),
				metadata: { isApplicationScoped: true },
			},
			{
				identifier: { id: "ZooCodeOrganization.zoo-code" },
				version: options.extensionVersion,
				location: location(options.extensionPath),
				metadata: { isApplicationScoped: true },
			},
		]),
	)
}
