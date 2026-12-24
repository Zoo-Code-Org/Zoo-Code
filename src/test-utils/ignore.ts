import ignore from "ignore"

import { RooIgnoreController } from "../core/ignore/RooIgnoreController"

/** Exercise the real ignore policy without a VS Code file watcher. */
export function createRooIgnoreControllerForTest(cwd: string, content: string): RooIgnoreController {
	const controller = Object.create(RooIgnoreController.prototype) as RooIgnoreController
	controller["cwd"] = cwd
	controller["ignoreInstance"] = ignore().add(content).add(".rooignore")
	controller.rooIgnoreContent = content
	return controller
}
