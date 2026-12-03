import fs from "fs"
import path from "path"

import { DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED } from "@roo-code/types"
import * as vscode from "vscode"

import { Package } from "../../shared/package"
import {
	type CommandDecision,
	findLongestPrefixMatch,
	getSingleCommandDecision,
	isShadowedByAnyEntry,
} from "./commands"

export type CommandListConfigKey = "allowedCommands" | "deniedCommands"

export interface CommandListScopes {
	global: string[]
	workspace: string[]
	merged: string[]
}

/**
 * The workspace layers of one command-list key, from `inspect()`. One capture
 * gives a save one consistent view for its reads, write target, and rollback.
 */
export interface CommandListInspection {
	workspaceValue?: string[]
	/**
	 * VS Code reports `null` here for a key that settings.json sets to `null`,
	 * so the type admits it and {@link selectWorkspaceCommandListLayer} decides
	 * what it means.
	 */
	workspaceFolderValue?: string[] | null
	/**
	 * The key's shipped default, which a save compares against the state copy to
	 * tell an activation-seeded copy from a key the user deleted.
	 */
	defaultValue?: string[]
}

/**
 * The configuration for every command-list read and write. It is scoped to
 * `folderResource` when given, else to the first workspace folder. Read and
 * write share this scoped path, because a `ConfigurationTarget.WorkspaceFolder`
 * update is legal only on a resource-scoped configuration.
 */
export function commandListConfiguration(folderResource?: vscode.Uri): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration(
		Package.name,
		folderResource ?? vscode.workspace.workspaceFolders?.[0]?.uri,
	)
}

/**
 * Resolves the workspace folder that holds a task's `cwd`, so enforcement
 * reads that folder's configuration and not the window's first folder. A child
 * task inherits the parent cwd and resolves the same way.
 *
 * The cwd arrives canonical. The registry holds roots as opened, so the lookup
 * compares each root's real path. A lexical compare alone would let an outer
 * root claim a symlinked deeper root's directory and skip its deny entries.
 * The deepest match wins, like VS Code's own containment.
 *
 * A root whose real path does not resolve is judged by its registered path.
 * One that cannot bound the cwd cannot own it either, so the remaining roots
 * still decide. One that may bound the cwd might own it, so no enclosing root
 * approves a command by standing in for it: the lookup returns `undefined`,
 * enforcement reads the global layer only, and the folder layer contributes
 * nothing to the decision.
 *
 * @param cwd - The task's working directory. Absent or empty keeps the
 * first-folder configuration. A nonempty cwd that names no folder drops the
 * folder layer, so enforcement reads the global layers alone.
 * @returns The containing folder's registry URI. It stays uncanonicalized,
 * because folder-scoped configuration resolves against the registry.
 */
export function commandListFolderForResource(cwd?: string): vscode.Uri | undefined {
	if (!cwd) {
		return undefined
	}

	// No folder decides the cwd. The caller then falls back to the pre-composed
	// state lists.
	try {
		// Longest match wins so an outer root cannot claim a symlinked deeper
		// root's directory. The separator guard keeps `/root/other` out of `/root`.
		let match: vscode.Uri | undefined
		let matchedLength = 0
		// The deepest claim from a root that may own the cwd but has no real
		// path. It is recorded rather than answered at once, because a resolving
		// root inside the claim may own the cwd and is the better-supported
		// candidate, so it must decide instead. Keeping the deepest claim rather
		// than the last one stops a shallower unresolvable root from ceding the
		// cwd merely because the registry listed it later.
		let unresolvedClaimLength: number | undefined
		for (const candidate of vscode.workspace.workspaceFolders ?? []) {
			const rootPath = realPathOrRegistered(candidate.uri.fsPath)
			if (rootPath === undefined) {
				// The root's real path is unknown, so its registered path is what
				// is left to bound the cwd. One that cannot bound the cwd cannot
				// own it, and skipping it lets the healthy roots decide. One that
				// may bound the cwd may own it, so no enclosing root may decide
				// instead: an enclosing root's allow would otherwise stand in for
				// this root's deny.
				const registeredPath = candidate.uri.fsPath
				if (!registeredRootContains(registeredPath, cwd)) {
					// A root opened at a link's path keeps a parent that still
					// resolves after the link breaks, and that parent bounds the
					// cwd of the directory the link pointed into. So the
					// registered spelling is not the only path a root can be
					// reached by. A link whose target lay outside its parent
					// stays unknowable: the registry records where the root was
					// opened, not where the link pointed. One whose target lay
					// inside a deeper resolving root's subtree is unknowable
					// too, and that root decides instead.
					const parentReal = realPathOrRegistered(path.dirname(registeredPath))
					if (parentReal === undefined || !registeredRootContains(parentReal, cwd)) {
						continue
					}
					unresolvedClaimLength = Math.max(unresolvedClaimLength ?? 0, parentReal.length)
				} else {
					unresolvedClaimLength = Math.max(unresolvedClaimLength ?? 0, registeredPath.length)
				}
				continue
			}
			// A filesystem root (`/`, `C:\`) already ends in a separator. A second separator stops child matching.
			const childPrefix = rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep
			if ((cwd === rootPath || cwd.startsWith(childPrefix)) && rootPath.length > matchedLength) {
				match = candidate.uri
				matchedLength = rootPath.length
			}
		}
		// A resolving root no deeper than the claim cannot be the one that owns
		// the cwd, so the claim stands and the folder layer stays absent.
		if (unresolvedClaimLength !== undefined && unresolvedClaimLength >= matchedLength) {
			return undefined
		}
		return match
	} catch {
		return undefined
	}
}

/**
 * Whether a registered root's own path can bound the cwd, tested without the
 * real path because this root has none. The cwd arrives canonical, so this
 * compare can disagree with the real path when a symlink stands between them.
 * That is why it decides only whether a root can own the cwd at all: a root
 * that fails this test cannot, and a root that passes may still not.
 *
 * @param registeredPath - The root's path as the registry holds it.
 * @param cwd - The task's working directory.
 * @returns True when the registered path bounds the cwd.
 */
function registeredRootContains(registeredPath: string, cwd: string): boolean {
	const childPrefix = registeredPath.endsWith(path.sep) ? registeredPath : registeredPath + path.sep
	return cwd === registeredPath || cwd.startsWith(childPrefix)
}

/**
 * The path that a workspace root compares by: its real path. The cwd is
 * already canonical, so the two sides agree only when both are. The native
 * resolver reports the on-disk spelling, which is what the cwd arrives as. The
 * JavaScript resolver keeps the caller's spelling on Windows, so a root opened
 * under different casing would never match a canonical cwd.
 *
 * A root that does not resolve gives `undefined`. The caller then decides from
 * the root's registered path whether that root can own the cwd.
 */
function realPathOrRegistered(fsPath: string): string | undefined {
	try {
		return fs.realpathSync.native(fsPath)
	} catch {
		return undefined
	}
}

export type WorkspaceCommandListLayer = "workspaceFolder" | "workspace"

export interface WorkspaceCommandListSelection {
	/** The layer that owns the workspace list, or `undefined` when none is set. */
	layer: WorkspaceCommandListLayer | undefined
	/** The layer's value. It is `undefined` only when `layer` is `undefined`. */
	value: string[] | undefined
}

/**
 * The value one named workspace layer holds, or `undefined` when that layer
 * holds none.
 *
 * This answers a different question from
 * {@link selectWorkspaceCommandListLayer}, which answers which layer wins. A
 * caller that needs to know whether a specific layer still exists must ask
 * here: a folder override appearing mid-save makes the selector report the
 * folder layer, and that is not the workspace layer vanishing.
 *
 * @param inspection - The layers from one `inspect()`, or `undefined` when the
 * lookup failed.
 * @param layer - The layer to read.
 * @returns That layer's list, or `undefined` when it holds none.
 */
export function workspaceLayerValue(
	inspection: CommandListInspection | undefined,
	layer: WorkspaceCommandListLayer,
): string[] | undefined {
	// `!= null` covers both an absent folder value and a stored null, which VS
	// Code uses to mean the same thing here: no folder override. An explicit `[]`
	// is a real override and survives the test.
	const folder = inspection?.workspaceFolderValue
	if (layer === "workspaceFolder") {
		return folder == null ? undefined : folder
	}
	return inspection?.workspaceValue
}

/**
 * Decides which configuration layer holds the workspace command list, and what
 * that layer holds, from one inspection. Every reader of the workspace layer
 * resolves it here: the enforcement read, the write target, and the save path's
 * re-read. A caller that picks the layer itself can disagree with the others
 * about which layer exists, and then write one layer while reading another.
 *
 * A `null` folder value means "no folder override", not an override that holds
 * nothing. VS Code reports `null` when settings.json sets the key to null, and
 * a stored null selects no folder layer, so the workspace value serves instead.
 * Reading it as an override would write a folder layer that no read ever saw.
 * An explicit `[]` is a real override and keeps the folder layer.
 *
 * The per-layer rule lives in {@link workspaceLayerValue}, so the layer that
 * wins and the layer a caller writes cannot disagree about what "set" means.
 *
 * @param inspection - The layers from one `inspect()`, or `undefined` when the
 * lookup failed.
 * @returns The owning layer and its value, both `undefined` when neither layer
 * is set.
 */
export function selectWorkspaceCommandListLayer(
	inspection: CommandListInspection | undefined,
): WorkspaceCommandListSelection {
	const folderValue = workspaceLayerValue(inspection, "workspaceFolder")
	if (folderValue !== undefined) {
		return { layer: "workspaceFolder", value: folderValue }
	}
	const workspaceList = workspaceLayerValue(inspection, "workspace")
	if (workspaceList !== undefined) {
		return { layer: "workspace", value: workspaceList }
	}
	return { layer: undefined, value: undefined }
}

/**
 * Reads one auto-approval command list from both configuration layers and
 * composes the list to enforce and display.
 *
 * The workspace layer comes from `inspect()`, not `get()`. `get()` returns the
 * effective value, which already folds in `globalValue`. A union with the
 * global layer would count an entry twice and would keep a global removal from
 * shrinking the enforced set. Which layer supplies the workspace list is
 * {@link selectWorkspaceCommandListLayer}'s decision, so a read agrees with the
 * target a save writes.
 *
 * @param configKey - The extension configuration key to read.
 * @param globalList - The list persisted in extension global state.
 * @param inspectionOverride - A pre-write snapshot. When present the function
 * uses it as-is, so a save shares one configuration state across its reads,
 * target, and rollback. Without it a failed lookup gives an empty workspace
 * layer.
 * @param folderResource - Workspace folder to scope to. `undefined` keeps the
 * first-folder default.
 * @returns The per-layer lists and their deduplicated union.
 */
export function readCommandListScopes(
	configKey: CommandListConfigKey,
	globalList: string[] | undefined,
	inspectionOverride?: CommandListInspection,
	folderResource?: vscode.Uri,
): CommandListScopes {
	const global = sanitizeCommandList(globalList)

	let inspected: CommandListInspection | undefined = inspectionOverride
	if (inspected === undefined) {
		// Guard only the lookup. It can fail before the workspace is ready. The reads
		// below have no failure mode of their own.
		try {
			inspected = commandListConfiguration(folderResource).inspect<string[]>(configKey)
		} catch {
			inspected = undefined
		}
	}

	const workspace = sanitizeCommandList(selectWorkspaceCommandListLayer(inspected).value)

	// Set union: an entry in both layers collapses to one.
	const merged = [...new Set([...global, ...workspace])]

	return { global, workspace, merged }
}

/**
 * Reads the user-level command list as it stands at decision time.
 *
 * Enforcement asks here on every decision, because the state copy it also holds
 * is baked from extension global state that is seeded once at activation. A
 * user who edits the list in their own settings.json afterwards would otherwise
 * be judged by the value from startup. The settings save path keeps its
 * snapshot instead: it hands {@link readCommandListScopes} a pre-write
 * inspection so one save compares against one configuration state, and a live
 * read there would judge the save against a layer edited mid-save.
 *
 * The state copy is the fallback for a read that failed: a lookup that throws or
 * reports a non-array cannot be read, and the copy keeps enforcement working
 * from the value it already holds rather than from an empty layer.
 *
 * An absent user layer is a successful read of nothing, which for
 * `allowedCommands` is not the same event as a failed read. This branch covers
 * the `undefined` `globalValue` that `inspect()` reports for a key the user
 * deleted and one the user never set, so the state copy is what separates them:
 * it stands in only while it still equals the inspected `defaultValue`, because
 * that equality is what an activation-seeded copy has and a since-removed list
 * does not. A copy that differs records a list the user no longer holds, so the
 * absent layer decides and no entry approves. An explicitly `null` value is not
 * a deletion here: it is not an array, so it takes the non-array fallback above.
 * `deniedCommands` keeps the copy either way: an empty deny list there would
 * approve commands the copy still denies, and a copy ahead of an absent deny key
 * is also what a half-failed write leaves behind.
 *
 * @param configKey - The extension configuration key to read.
 * @param stateCopy - The seeded copy to use when the live read is unavailable.
 * @param folderResource - Workspace folder to scope to. `undefined` keeps the
 * first-folder default.
 * @returns The live user-level list; the state copy when the read failed or the
 * copy still equals the shipped default; no entries when the user removed an
 * allow list.
 */
export function readLiveGlobalCommandList(
	configKey: CommandListConfigKey,
	stateCopy: string[] | undefined,
	folderResource?: vscode.Uri,
): string[] {
	try {
		const inspected = commandListConfiguration(folderResource).inspect<string[]>(configKey)
		if (Array.isArray(inspected?.globalValue)) {
			return sanitizeCommandList(inspected.globalValue)
		}
		if (inspected !== undefined && inspected.globalValue === undefined && configKey === "allowedCommands") {
			// Compared sanitized on both sides: the copy leaves here sanitized, so a
			// raw default would compare unequal to its own sanitized spelling.
			const copy = sanitizeCommandList(stateCopy)
			const shippedDefault = sanitizeCommandList(inspected.defaultValue)
			const copyIsShippedDefault =
				Array.isArray(inspected.defaultValue) &&
				shippedDefault.length === copy.length &&
				shippedDefault.every((entry) => copy.includes(entry))
			return copyIsShippedDefault ? copy : []
		}
		return sanitizeCommandList(stateCopy)
	} catch {
		return sanitizeCommandList(stateCopy)
	}
}

export interface CommandListWriteScopes {
	globalWrite: string[]
	workspaceWrite: string[]
}

/**
 * Splits the dialog's merged list back into the two layers that composed it,
 * so a save cannot flatten workspace entries into global settings.
 *
 * The caller hands already-filtered layers: {@link displayedCommandListScopes}
 * applied the deletions, so neither argument loses an entry here. What is left
 * is where a new entry lands: an entry the submission carries that no layer held
 * at save start is new, and it goes to the global layer, as dialog edits did
 * before.
 *
 * Held by no layer is not on its own what makes an entry new. The submission is
 * the list the dialog showed, so an entry it displayed and no layer holds any
 * more was removed by another writer while the dialog was open: the submission
 * is stale about it, and the user's intent was not to add it. Promotion
 * therefore also requires that the dialog did not display the entry. A layer
 * snapshot cannot answer that question — the stale entry and a freshly typed one
 * are equally absent from it — so the display fact is passed separately.
 *
 * @param incoming - The full merged list sent by the webview on save.
 * @param workspaceLayer - The workspace write's entries, already filtered.
 * @param globalLayer - The global write's entries, already filtered.
 * @param known - Every entry any layer held at save start.
 * @param displayed - Every entry the dialog displayed. An entry here that no
 * layer holds is stale dialog state, so it is dropped rather than promoted.
 * @returns The per-layer values to write back.
 */
export function splitCommandListScopes(
	incoming: string[],
	workspaceLayer: string[],
	globalLayer: string[],
	known: string[],
	displayed: string[],
): CommandListWriteScopes {
	const kept = new Set(sanitizeCommandList(incoming))
	const knownEntries = new Set(sanitizeCommandList(known))
	const displayedEntries = new Set(sanitizeCommandList(displayed))

	// Deduplicated so re-writing a layer cannot introduce duplicates.
	return {
		workspaceWrite: [...new Set(sanitizeCommandList(workspaceLayer))],
		globalWrite: [
			...new Set(sanitizeCommandList(globalLayer)),
			// Preserve the dialog's ordering for entries the user added. A displayed
			// entry is not one of them: it was on screen, so a layer held it then, and
			// its absence from every layer now is another writer's removal.
			...[...kept].filter((command) => !knownEntries.has(command) && !displayedEntries.has(command)),
		],
	}
}

export interface DisplayedCommandListScopes {
	/** Baseline entries the dialog displayed for the global layer. */
	displayedGlobal: string[]
	/** Baseline entries the dialog displayed for the workspace layer. */
	displayedWorkspace: string[]
	/** The global write's entries: the layer as it stands, less this save's deletions. */
	writableGlobal: string[]
	/** The workspace write's entries: the layer as it stands, less this save's deletions. */
	writableWorkspace: string[]
}

/**
 * Decides which entries a save deletes, from what the dialog displayed.
 *
 * A save deletes an entry from a layer only when the dialog displayed that
 * entry for that layer and the submission omits it. An entry the dialog never
 * showed is carried into that layer's write unchanged: the save has no evidence
 * about it, and it may be an edit another writer made while the dialog was open.
 * Deleting it would lose that edit.
 *
 * The displayed set is the baseline itself, with no store confirming it. On a
 * default install no configuration layer exists, so a seeded or file-added entry
 * is held by the state copy alone, and requiring a store would disqualify an
 * entry the user really did see. Membership is deliberately not a term: it
 * answers "which store holds this?", never "did the dialog show it?".
 *
 * The baseline is one merged list, so it cannot say which layer showed an entry:
 * a global entry appears there too. The workspace layer's displayed set therefore
 * comes from its own field, and the flat baseline only stands in for the global
 * layer. Without that field the save carries every workspace entry rather than
 * deleting one it has no evidence about — under-deleting costs an edit, while
 * deleting an entry the workspace layer never showed destroys data.
 *
 * A displayed entry the configuration does not hold is written back only when the
 * shipped default names it. Otherwise the state copy is a key the user deleted,
 * and writing it back is the leak this rule exists to remove.
 *
 * A sender that omits the baseline has no displayed list, so every entry its
 * layers hold counts as displayed and an omission is a deletion. That is the
 * rule every save applied before the baseline existed, and keeping it here is
 * what makes such a sender's deletions still land. The settings dialog always
 * sends a baseline, so this branch is compatibility for a sender that does not.
 *
 * @param input.baseline - The merged list the dialog displayed, or `undefined`
 * when the sender sent none.
 * @param input.incoming - The submitted list.
 * @param input.stateCopy - The extension state copy, which display reads as the
 * global layer.
 * @param input.configGlobal - The configuration's global layer at save start,
 * together with any activation-seeded copy the caller counts as global state.
 * @param input.workspaceNow - The workspace layer as it stands at save start.
 * @param input.gateAtDisplay - The gate as the dialog showed it. `false` means
 * the workspace layer was not displayed.
 * @param input.workspaceDisplayed - The workspace-layer entries the dialog showed,
 * when the sender says. Absent means it cannot, and the save then carries every
 * workspace entry rather than deleting one it has no evidence about.
 * @param input.globalDisplayed - The global-layer entries the dialog showed, when
 * the sender says. Absent means it cannot, and the merged baseline then stands in
 * for the global layer.
 * @param input.seededEntries - The entries the shipped default vouches for, from
 * the caller's seeded global copy. A value comparison against the default, never
 * a store-membership test.
 * @returns The two displayed sets and the two write lists.
 */
export function displayedCommandListScopes(input: {
	baseline: string[] | undefined
	incoming: string[]
	stateCopy: string[]
	configGlobal: string[]
	workspaceNow: string[]
	gateAtDisplay: boolean | undefined
	workspaceDisplayed?: string[]
	/**
	 * The global-layer entries the dialog showed, when the sender says. Absent means
	 * the sender cannot say, and the merged baseline then stands in for the global
	 * layer — which is what treats a global entry added after display as displayed.
	 */
	globalDisplayed?: string[]
	seededEntries: string[]
}): DisplayedCommandListScopes {
	const submitted = new Set(sanitizeCommandList(input.incoming))
	const workspace = sanitizeCommandList(input.workspaceNow)
	const stateCopy = sanitizeCommandList(input.stateCopy)
	const config = sanitizeCommandList(input.configGlobal)
	const seededSet = new Set(sanitizeCommandList(input.seededEntries))
	// A baseline of another runtime type cannot answer the display-time question, so
	// it is read as absent. The sender then gets the compatibility rule below.
	const hasBaseline = Array.isArray(input.baseline)
	const baseline = hasBaseline ? sanitizeCommandList(input.baseline) : []
	const heldGlobal = [...new Set([...config, ...stateCopy])]

	// With a baseline, only the workspace field can say what the workspace layer
	// showed. Its absence is read as "nothing shown for this layer", which carries
	// every workspace entry instead of deleting one the dialog never displayed.
	const displayedWorkspace = hasBaseline
		? input.gateAtDisplay === false
			? []
			: sanitizeCommandList(input.workspaceDisplayed)
		: workspace
	const displayedWorkspaceSet = new Set(displayedWorkspace)
	// The global layer's own field answers this when the sender sends one. The merged
	// baseline stands in otherwise: it names every displayed entry, including a global
	// one another writer added after the dialog opened, and only this field separates
	// the two.
	const displayedGlobalSet = hasBaseline
		? new Set(input.globalDisplayed === undefined ? baseline : sanitizeCommandList(input.globalDisplayed))
		: new Set(heldGlobal)
	const configSet = new Set(config)

	// Only a displayed entry can be deleted by omission. Everything else is
	// carried into the write, which is what makes an unshown file edit survive.
	const writableWorkspace = workspace.filter((entry) => !displayedWorkspaceSet.has(entry) || submitted.has(entry))
	const writableGlobal = heldGlobal.filter(
		(entry) =>
			!displayedGlobalSet.has(entry) || (submitted.has(entry) && (configSet.has(entry) || seededSet.has(entry))),
	)

	return { displayedGlobal: [...displayedGlobalSet], displayedWorkspace, writableGlobal, writableWorkspace }
}

/**
 * Picks the configuration target that owns the current workspace layer for
 * `configKey`. It reads through the same scoped configuration as
 * `readCommandListScopes`, and takes the layer from
 * {@link selectWorkspaceCommandListLayer}, so the target is the layer a read
 * saw.
 *
 * - The folder layer gives `WorkspaceFolder`.
 * - Else the workspace layer gives `Workspace`.
 * - No layer gives `undefined`, so an empty workspace layer never appears in
 *   settings.json.
 *
 * @param configKey - The extension configuration key to inspect.
 * @param inspectionOverride - A caller snapshot. When present it alone picks
 * the target, so a save stays on one configuration state. Without it a failed
 * lookup means no workspace layer exists.
 * @returns The workspace-scoped target to write, or `undefined`.
 */
export function resolveWorkspaceWriteTarget(
	configKey: CommandListConfigKey,
	inspectionOverride?: CommandListInspection,
): vscode.ConfigurationTarget.WorkspaceFolder | vscode.ConfigurationTarget.Workspace | undefined {
	let inspected: CommandListInspection | undefined = inspectionOverride
	if (inspected === undefined) {
		// Same guard as `readCommandListScopes`: a failure means no workspace layer.
		try {
			inspected = commandListConfiguration().inspect<string[]>(configKey)
		} catch {
			inspected = undefined
		}
	}

	switch (selectWorkspaceCommandListLayer(inspected).layer) {
		case "workspaceFolder":
			return vscode.ConfigurationTarget.WorkspaceFolder
		case "workspace":
			return vscode.ConfigurationTarget.Workspace
		default:
			return undefined
	}
}

/**
 * The global entries that hide a workspace entry from display.
 *
 * This is the single construction of that set. {@link resolveEffectiveCommandLists}
 * filters both workspace layers against it, so an entry here is one the dialog never
 * showed and the save therefore has no display evidence about. The concatenation is
 * deliberately not deduplicated: the composition's output order is part of what the
 * display and the save both read.
 *
 * @param allowGlobal - The `allowedCommands` global layer.
 * @param denyGlobal - The `deniedCommands` global layer.
 * @returns Both layers concatenated, allow first.
 */
export function globalShadowEntries(allowGlobal: string[], denyGlobal: string[]): string[] {
	return [...allowGlobal, ...denyGlobal]
}

export interface CommandListBaselineClassification {
	/**
	 * Entries a layer held at save start that the baseline and the submission both
	 * omit, and that display did not hide.
	 */
	externallyAdded: string[]
}

/**
 * Reports the entries a layer gained while the settings dialog was open.
 *
 * An entry a layer holds, that the baseline the dialog rendered omits, and that
 * the submission also omits was added by another writer after display. The save
 * writes it back and warns the user about it.
 *
 * A workspace entry counts only when the gate was on at display. With the gate
 * off the dialog showed no workspace entry at all, so every one of them is
 * absent from the baseline, and reporting them would warn on every save.
 *
 * The gate being on is not enough. The composition drops a workspace entry that
 * a global entry covers, so the dialog never showed it and its absence from the
 * baseline is display, not addition. {@link isShadowedByAnyEntry} is the
 * predicate the composition applies, and {@link globalShadowEntries} is the set
 * it applies it to. The composition shadows across both keys, so this function
 * takes the other key's global layer as an input and widens the shadow array to
 * match. Membership stays single-key: an entry this key's own global layer holds
 * is always displayed, so it is still reported even when the other key covers it.
 *
 * @param input.baseline - The lists the dialog displayed for this key, or
 * `undefined` when the sender shows no lists.
 * @param input.incoming - The submitted list for this key.
 * @param input.currentScopes - The layers read from the state copy and the
 * save-start snapshot.
 * @param input.configGlobalAtSaveStart - The configuration's global layer at
 * save start.
 * @param input.gateAtDisplay - The gate as the dialog showed it, if it sent it.
 * @param input.globalShadowAtSaveStart - The global layers of **both** command
 * lists at save start, composed as {@link resolveEffectiveCommandLists} composes
 * them. It widens only the shadow test, so an entry the other key's global layer
 * hid is not reported as an addition. Absent means only this key's own globals
 * are considered, which is the pre-existing behaviour.
 * @returns The externally added entries.
 */
export function classifyCommandListBaseline(input: {
	baseline: string[] | undefined
	incoming: string[]
	currentScopes: CommandListScopes
	configGlobalAtSaveStart: string[]
	gateAtDisplay: boolean | undefined
	globalShadowAtSaveStart?: string[]
}): CommandListBaselineClassification {
	const { baseline, incoming, currentScopes, configGlobalAtSaveStart, gateAtDisplay } = input

	if (!Array.isArray(baseline)) {
		return { externallyAdded: [] }
	}

	// The union spans every layer that can hold an entry at save start, because
	// the state copy lags the configuration.
	const heldAtSaveStart = [
		...new Set([...currentScopes.workspace, ...currentScopes.global, ...configGlobalAtSaveStart]),
	]
	// The global layer the dialog rendered, which decides whether a workspace-only
	// entry was shadowed and so never shown.
	const globalEntriesAtSaveStart = [...new Set([...currentScopes.global, ...configGlobalAtSaveStart])]
	// Membership stays on this key's own globals: an entry a global layer holds is
	// always displayed, so reporting it is correct even when the other key covers it.
	// The shadow test is the one the composition applies, so it sees both keys.
	const globalEntrySet = new Set(globalEntriesAtSaveStart)
	const shadowEntries = globalShadowEntries(globalEntriesAtSaveStart, input.globalShadowAtSaveStart ?? [])
	const externallyAdded = heldAtSaveStart.filter(
		(entry) =>
			!baseline.includes(entry) &&
			!incoming.includes(entry) &&
			// With the gate off no workspace entry was displayed, so only a global
			// entry can be a genuine addition.
			(gateAtDisplay !== false || configGlobalAtSaveStart.includes(entry)) &&
			// The gate can hide a workspace entry from display even when it is on: the
			// composition drops any workspace entry a global entry already covers. Such
			// an entry is absent from the baseline because it was never shown, not
			// because it was added, so reporting it would warn on every save. Only an
			// entry no global layer holds can be hidden this way: a global entry is
			// always displayed, so an entry a global layer holds was shown even when a
			// global entry also covers its workspace copy.
			(globalEntrySet.has(entry) || gateAtDisplay === false || !isShadowedByAnyEntry(entry, shadowEntries)),
	)

	return { externallyAdded }
}

export type CommandListRollbackOutcome =
	/** The global write never landed, so nothing needs undoing. */
	| { status: "not-applied" }
	/** The global delta is undone, and no entry of another writer was lost. */
	| { status: "rolled-back" }
	| { status: "re-read-failed"; message: string }
	| { status: "restore-failed"; message: string }

/**
 * Reconciles a failed or half-applied command-list save against its own global
 * write.
 *
 * The undo is a delta against a fresh read, so an entry a third party added
 * mid-save survives. It never rewinds to a snapshot, because the configuration
 * API offers no compare-and-set.
 *
 * @param input.key - The command-list key that failed.
 * @param input.failure - The failure text of the write that threw.
 * @param input.globalWrite - The global list this save attempted.
 * @param input.configGlobalAtSaveStart - The configuration's global layer at
 * save start, which is the delta baseline.
 * @param input.globalLayerAtSaveStart - The same layer, kept as absent when the
 * key had no global value.
 * @param input.globalWriteApplied - Whether this save's global write landed.
 * @param input.readGlobalLayer - Reads the global layer now. It may throw.
 * @param input.writeGlobalLayer - Writes the global layer, or clears the key
 * with `undefined`. It may reject.
 * @returns The outcome. Only `rolled-back` states that the undo landed.
 */
export async function rollbackFailedCommandListWrite(input: {
	key: CommandListConfigKey
	failure: string
	globalWrite: string[]
	configGlobalAtSaveStart: string[]
	globalLayerAtSaveStart: string[] | undefined
	globalWriteApplied: boolean
	readGlobalLayer: () => string[] | undefined
	writeGlobalLayer: (value: string[] | undefined) => PromiseLike<unknown>
}): Promise<CommandListRollbackOutcome> {
	if (!input.globalWriteApplied) {
		return { status: "not-applied" }
	}

	const { key, failure, globalWrite, configGlobalAtSaveStart, globalLayerAtSaveStart } = input

	// Undo exactly this save's global delta, against a fresh read, so entries a
	// third party added mid-save survive. A snapshot rewind would clobber them,
	// because the configuration API offers no compare-and-set.
	const addedByThisSave = globalWrite.filter((entry) => !configGlobalAtSaveStart.includes(entry))
	const removedByThisSave = configGlobalAtSaveStart.filter((entry) => !globalWrite.includes(entry))
	// A failed re-read means nothing is safe to write. The save-start fallback
	// is the clobber this path avoids.
	let freshGlobalValue: string[] | undefined
	try {
		freshGlobalValue = input.readGlobalLayer()
	} catch (reReadError) {
		return {
			status: "re-read-failed",
			message: `Failed to save ${key}: ${failure}. The global-scoped value could not be re-read to undo this save: ${reReadError}. Review the command lists in your user and workspace settings.`,
		}
	}
	// The compensation decides the global layer from four cases, in this order.
	// (a) No value now: the layer that existed at save start is gone, so a later
	//     writer deleted it. Clearing the key is that writer's decision, and the
	//     entries this save removed must not come back.
	// (b) The value now is this save's own write, order aside: the half-applied
	//     save itself, so the entries this save removed go back. A layer that
	//     started absent is restored to absence, because an empty layer left
	//     behind reads back as the user's explicit empty override.
	// (c) An empty value now while this save wrote entries: another writer
	//     cleared the layer. That clear outranks this save's removal, and
	//     restoring over it would re-add entries the user just deleted.
	// (d) Anything else, in particular a value that merely gained entries: the
	//     difference is not a decision about the entries this save removed, so
	//     they go back beside the additions.
	const globalLayerExistsNow = freshGlobalValue !== undefined
	const freshIsThisSavesWrite =
		freshGlobalValue !== undefined &&
		freshGlobalValue.length === globalWrite.length &&
		freshGlobalValue.every((entry) => globalWrite.includes(entry))
	const freshClearedByAnotherWriter =
		freshGlobalValue !== undefined && freshGlobalValue.length === 0 && globalWrite.length > 0
	// Case (c) yields to the clear; cases (b) and (d) restore the removals. Case
	// (a) never reaches this list, because it clears the key instead.
	const restoreRemovedByThisSave = freshIsThisSavesWrite || !freshClearedByAnotherWriter
	const globalUndo = [
		...new Set([
			...(freshGlobalValue ?? []).filter((entry) => !addedByThisSave.includes(entry)),
			...(restoreRemovedByThisSave ? removedByThisSave : []),
		]),
	]
	// Case (b) over a start that held no layer restores the absence itself. An
	// empty layer left behind would read back as the user's explicit override.
	const ownWriteRestoresAbsence =
		globalLayerAtSaveStart === undefined && freshIsThisSavesWrite && globalUndo.length === 0
	try {
		if (!globalLayerExistsNow) {
			// Case (a): the key had a layer at save start, so its absence now is a
			// deletion by a later writer. That decision outranks this save's removed
			// delta, exactly as another writer's `[]` does. Writing the removed entries
			// back would resurrect a layer the user deleted.
			await input.writeGlobalLayer(undefined)
		} else if (ownWriteRestoresAbsence) {
			await input.writeGlobalLayer(undefined)
		} else {
			await input.writeGlobalLayer(globalUndo)
		}
	} catch (restoreError) {
		// The undo itself failed. The configuration keeps the partially written
		// values, and the code skips the extension global-state write. Stored
		// state therefore never reflects a save that did not complete. The user
		// hears about both failures.
		return {
			status: "restore-failed",
			message: `Failed to save ${key}: ${failure}. The global-scoped restore also failed: ${restoreError}. Review the command lists in your user and workspace settings.`,
		}
	}

	return { status: "rolled-back" }
}

/**
 * Reads the gate that decides whether workspace command lists take part in
 * enforcement and display. Its manifest scope is "application", so only user
 * settings change it. A failed lookup keeps the workspace layers inert. That
 * result can only narrow the layers that apply, and it can never widen
 * approvals.
 */
export function workspaceCommandListsEnabled(): boolean {
	try {
		return commandListConfiguration().get<boolean>("workspaceCommandListsEnabled") === true
	} catch {
		return DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED
	}
}

export interface EffectiveCommandLists {
	allowed: string[]
	denied: string[]
	/** The global layer's allow entries: they decide every command they match. */
	globalAllow: string[]
	/** Deny-side counterpart of {@link globalAllow}. */
	globalDeny: string[]
	/**
	 * Workspace allow entries that the gate and shadowing kept. They decide
	 * only commands that no global entry matches.
	 */
	keptWorkspaceAllow: string[]
	/** Deny-side counterpart of {@link keptWorkspaceAllow}. */
	keptWorkspaceDeny: string[]
}

/**
 * Composes the raw per-key layers into the pair that the dialog displays and
 * the layer split that {@link getEffectiveCommandDecision} matches against.
 * Display and enforcement therefore share one pass.
 *
 * Gate off: the global layers are effective as they stand. Gate on: a
 * workspace entry survives only when no global entry shadows it. Shadowing
 * works both ways, so a global allow silences a workspace deny and a global
 * deny silences a workspace allow. A surviving entry may overlap a global
 * entry without a shadow, and the overlap is harmless because the global
 * layer decides every command it matches.
 *
 * Composing here keeps the raw layers intact for the save path, which derives
 * its write split from them.
 *
 * @param allowScopes - Raw `allowedCommands` layers from readCommandListScopes.
 * @param denyScopes - Raw `deniedCommands` layers from readCommandListScopes.
 * @param enabled - The value of the `workspaceCommandListsEnabled` gate.
 * @returns The effective allow/deny lists and the per-layer split behind them.
 */
export function resolveEffectiveCommandLists(
	allowScopes: CommandListScopes,
	denyScopes: CommandListScopes,
	enabled: boolean,
): EffectiveCommandLists {
	const globalAllow = allowScopes.global
	const globalDeny = denyScopes.global
	const globalEntries = globalShadowEntries(globalAllow, globalDeny)

	const keptWorkspaceAllow = enabled
		? allowScopes.workspace.filter((entry) => !isShadowedByAnyEntry(entry, globalEntries))
		: []
	const keptWorkspaceDeny = enabled
		? denyScopes.workspace.filter((entry) => !isShadowedByAnyEntry(entry, globalEntries))
		: []

	const allowed = [...new Set([...globalAllow, ...keptWorkspaceAllow])]
	const denied = [...new Set([...globalDeny, ...keptWorkspaceDeny])]

	return { allowed, denied, globalAllow, globalDeny, keptWorkspaceAllow, keptWorkspaceDeny }
}

/**
 * Decides one command. Any matching global entry decides it: a user allow
 * outranks a project deny, and a user deny outranks a project allow. Workspace
 * entries apply only where no global entry matches. Inside a layer the
 * matcher rules hold: the longest prefix wins and an equal-length conflict
 * denies. The command matcher splits chains.
 *
 * @param command - The single (unchained) command to decide.
 * @param effective - A composition from {@link resolveEffectiveCommandLists}.
 * @returns The decision from the matching layer.
 */
export function getEffectiveCommandDecision(command: string, effective: EffectiveCommandLists): CommandDecision {
	// Ask the precedence question first: does the global layer match at all?
	if (findLongestPrefixMatch(command, [...effective.globalAllow, ...effective.globalDeny]) !== null) {
		return getSingleCommandDecision(command, effective.globalAllow, effective.globalDeny)
	}
	return getSingleCommandDecision(command, effective.keptWorkspaceAllow, effective.keptWorkspaceDeny)
}

export function sanitizeCommandList(list: unknown): string[] {
	if (!Array.isArray(list)) {
		return []
	}

	return list.filter((command): command is string => typeof command === "string" && command.trim().length > 0)
}
