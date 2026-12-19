import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED, globalSettingsSchema } from "@roo-code/types";
import * as vscode from "vscode";
import { Package } from "../../../shared/package";
import { makeUri, makeWorkspaceConfiguration } from "../../../test-utils/vscode";
import { classifyCommandListBaseline, commandListFolderForResource, displayedCommandListScopes, getEffectiveCommandDecision, readCommandListScopes, resolveEffectiveCommandLists, resolveWorkspaceWriteTarget, rollbackFailedCommandListWrite, selectLiveGlobalCommandList, splitCommandListScopes, workspaceCommandListsEnabled, workspaceLayerValue, } from "../commandScope";
import { getSingleCommandDecision } from "../commands";
import { checkAutoApproval } from "../index";
import { baseState } from "./fixtures";
// Double for `vscode.workspace.workspaceFolders`. The module mock reads
// this object, so a test changes the open folders without a new mock.
// `foldersByPath` backs `getWorkspaceFolder`, so a test controls which cwd
// resolves to which root. `throwsOnFoldersRead` makes the getter fail once,
// which stands for a workspace that cannot answer the lookup.
const workspaceState = vi.hoisted(() => ({
    workspaceFolders: undefined,
    foldersByPath: new Map(),
    throwsOnFoldersRead: false,
}));
// Double for `fs.realpathSync`. Only this binding is replaced. Every other fs
// call stays real, and the manifest and real-filesystem tests use
// `importOriginal`. The double resolves each path to itself: the mock roots
// exist on no filesystem, and an unresolvable root gives no folder layer.
// Tests that need other behavior script the double.
const fsState = vi.hoisted(() => ({
    // The real implementations, saved by the mock so a test can delegate to them.
    realRealpathSync: null,
    realRealpathSyncNative: null,
}));
vi.mock("fs", async (importOriginal) => {
    const actual = await importOriginal();
    fsState.realRealpathSync = (target) => String(actual.realpathSync(target));
    fsState.realRealpathSyncNative = (target) => String(actual.realpathSync.native(target));
    // Production resolves a workspace root with `fs.realpathSync.native`, and
    // this spec scripts `fs.realpathSync`. One function object serves both
    // spellings, so a scripted behavior reaches the production call.
    const realpathSyncBase = vi.fn((target) => String(target));
    const realpathSync = Object.assign(realpathSyncBase, { native: realpathSyncBase });
    // Interop: production code imports the default export, this spec imports the
    // named one. Both must see the same double.
    const actualDefault = actual.default ?? actual;
    return {
        ...actual,
        default: { ...actualDefault, realpathSync },
        realpathSync,
    };
});
/** The unmocked `fs.realpathSync`, for tests that pin real-filesystem behavior. */
function realPath(target) {
    if (!fsState.realRealpathSync) {
        throw new Error("the fs module mock did not capture the unmocked realpathSync");
    }
    return fsState.realRealpathSync(target);
}
/** The unmocked `fs.realpathSync.native`, which reports the on-disk spelling. */
function realPathNative(target) {
    if (!fsState.realRealpathSyncNative) {
        throw new Error("the fs module mock did not capture the unmocked realpathSync.native");
    }
    return fsState.realRealpathSyncNative(target);
}
vi.mock("vscode", () => ({
    ConfigurationTarget: {
        Global: 1,
        Workspace: 2,
        WorkspaceFolder: 3,
    },
    Uri: {
        // Structural local stand-in: the resolver only carries the path
        // through to `getWorkspaceFolder`.
        file: (fsPath) => ({ scheme: "file", authority: "", path: fsPath, fsPath, query: "", fragment: "" }),
    },
    workspace: {
        get workspaceFolders() {
            if (workspaceState.throwsOnFoldersRead) {
                // One throw only, like the test it serves. A second throw would fail every
                // later read, including the first-folder default the composition performs.
                workspaceState.throwsOnFoldersRead = false;
                throw new Error("workspace unavailable");
            }
            return workspaceState.workspaceFolders;
        },
        getConfiguration: vi.fn(),
        // Mirrors VS Code's lexical containment: a prefix test on the registered
        // paths, guarded by the platform separator. The folder lookup does not use
        // this double. It compares roots by real path. The double stays faithful, so
        // a test can register an outer root that lexically contains a symlinked
        // root's target. That outer root must not decide the folder match.
        getWorkspaceFolder: vi.fn((resource) => {
            const fsPath = resource?.fsPath ?? "";
            for (const [folderPath, uri] of workspaceState.foldersByPath) {
                if (fsPath === folderPath || fsPath.startsWith(folderPath + path.sep)) {
                    return { uri };
                }
            }
            return undefined;
        }),
    },
}));
function mockConfiguration({ inspect, effective = [] } = {}) {
    const config = makeWorkspaceConfiguration();
    // The mock scripts the shared double after creation, so the fixture needs no type assertion.
    vi.mocked(config.get).mockReturnValue(effective);
    vi.mocked(config.inspect).mockReturnValue(inspect);
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config);
}
describe("readCommandListScopes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("reads the workspace layer from the workspace-scoped configuration value", () => {
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker"] } });
        const scopes = readCommandListScopes("deniedCommands", []);
        expect(scopes.workspace).toEqual(["docker"]);
        expect(scopes.merged).toEqual(["docker"]);
    });
    it("prefers the workspace-folder value over the workspace value", () => {
        mockConfiguration({
            inspect: {
                key: "deniedCommands",
                workspaceValue: ["docker"],
                workspaceFolderValue: ["pnpm docker"],
            },
        });
        const scopes = readCommandListScopes("deniedCommands", []);
        expect(scopes.workspace).toEqual(["pnpm docker"]);
        expect(scopes.merged).toEqual(["pnpm docker"]);
    });
    it("ignores the effective get() value so global-scoped entries are not double-counted", () => {
        // A real get() folds globalValue into the result. Reading the workspace
        // layer from get() would leak the user-only entry "npm" into that layer.
        mockConfiguration({
            inspect: { key: "allowedCommands", globalValue: ["npm"], workspaceValue: ["docker"] },
            effective: ["npm", "docker"],
        });
        const scopes = readCommandListScopes("allowedCommands", []);
        expect(scopes.workspace).toEqual(["docker"]);
        expect(scopes.merged).toEqual(["docker"]);
    });
    it("returns an empty workspace layer when only globalValue is set", () => {
        mockConfiguration({
            inspect: { key: "allowedCommands", globalValue: ["npm"] },
            effective: ["npm"],
        });
        const scopes = readCommandListScopes("allowedCommands", []);
        expect(scopes.workspace).toEqual([]);
        expect(scopes.merged).toEqual([]);
    });
    it("unions global and workspace layers with deduplication and stable order", () => {
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker", "rm"] } });
        const scopes = readCommandListScopes("deniedCommands", ["git", "docker"]);
        expect(scopes.global).toEqual(["git", "docker"]);
        expect(scopes.workspace).toEqual(["docker", "rm"]);
        expect(scopes.merged).toEqual(["git", "docker", "rm"]);
    });
    it("drops blank and non-string entries from both layers", () => {
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker", "  "] } });
        const scopes = readCommandListScopes("deniedCommands", ["git", "", "   "]);
        expect(scopes.global).toEqual(["git"]);
        expect(scopes.workspace).toEqual(["docker"]);
        expect(scopes.merged).toEqual(["git", "docker"]);
    });
    it("treats a missing inspect result as an empty workspace layer", () => {
        mockConfiguration({ inspect: undefined });
        const scopes = readCommandListScopes("deniedCommands", ["git"]);
        expect(scopes.workspace).toEqual([]);
        expect(scopes.merged).toEqual(["git"]);
    });
    it("falls back to an empty workspace layer when the configuration lookup throws", () => {
        vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => {
            throw new Error("configuration unavailable");
        });
        const scopes = readCommandListScopes("deniedCommands", ["git"]);
        expect(scopes.workspace).toEqual([]);
        expect(scopes.merged).toEqual(["git"]);
    });
    it("takes the workspace layer from a caller-supplied snapshot without reading the configuration", () => {
        // The save path passes one captured inspection to every derivation. The
        // snapshot is authoritative, so the configuration must not be read again.
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["stale"] } });
        const scopes = readCommandListScopes("deniedCommands", [], { workspaceValue: ["docker"] });
        expect(scopes.workspace).toEqual(["docker"]);
        expect(scopes.merged).toEqual(["docker"]);
        expect(vscode.workspace.getConfiguration).not.toHaveBeenCalled();
    });
});
describe("splitCommandListScopes", () => {
    // The caller applies the deletions, so each layer argument arrives already
    // filtered. The function's remaining job is routing: a layer keeps what it was
    // handed, and a submitted entry that no layer holds and the dialog never
    // displayed is new and goes to global.
    it("keeps workspace entries in the workspace layer and routes new entries to global", () => {
        // The dialog sends the merged list back. A workspace-only entry such as
        // "docker" must not reach the global write.
        const result = splitCommandListScopes(["docker", "aws"], ["docker"], [], ["docker"], ["docker"]);
        expect(result.workspaceWrite).toEqual(["docker"]);
        expect(result.globalWrite).toEqual(["aws"]);
    });
    it("keeps a global entry in the global layer", () => {
        const result = splitCommandListScopes(["git"], [], ["git"], ["git"], ["git"]);
        expect(result.workspaceWrite).toEqual([]);
        expect(result.globalWrite).toEqual(["git"]);
    });
    it("keeps an entry present in both layers in both layers when retained", () => {
        // Do not delete the user's global entry because the current folder also
        // defines it. The user authored the entry in both scopes and kept it.
        const result = splitCommandListScopes(["docker"], ["docker"], ["docker"], ["docker"], ["docker"]);
        expect(result.workspaceWrite).toEqual(["docker"]);
        expect(result.globalWrite).toEqual(["docker"]);
    });
    it("writes each layer as the caller filtered it", () => {
        // A deleted entry never reaches this function: the caller removed it from the
        // layer argument, and the function writes what it was handed.
        const result = splitCommandListScopes(["git"], [], ["git"], ["git"], ["git"]);
        expect(result.workspaceWrite).toEqual([]);
        expect(result.globalWrite).toEqual(["git"]);
    });
    it("routes entries the dialog seeded to the layer they came from", () => {
        const result = splitCommandListScopes(["git", "docker", "pnpm docker", "aws"], ["docker", "pnpm docker"], ["git"], ["docker", "pnpm docker", "git"], ["git", "docker", "pnpm docker"]);
        expect(result.workspaceWrite).toEqual(["docker", "pnpm docker"]);
        expect(result.globalWrite).toEqual(["git", "aws"]);
    });
    it("orders the global write as existing global entries then new entries in dialog order", () => {
        const result = splitCommandListScopes(["aws", "git", "npm"], ["docker"], ["git"], ["docker", "git"], ["docker", "git"]);
        expect(result.globalWrite).toEqual(["git", "aws", "npm"]);
    });
    it("drops blank and non-string entries from the incoming list", () => {
        // Deliberate wrong runtime type: configuration lists arrive as unknown,
        // so the sanitizer must drop non-strings instead of throwing on them.
        const result = splitCommandListScopes(["git", "", "   ", 42], [], ["git"], ["git"], ["git"]);
        expect(result.globalWrite).toEqual(["git"]);
        expect(result.workspaceWrite).toEqual([]);
    });
    it("deduplicates layers so re-writing cannot introduce duplicates", () => {
        const result = splitCommandListScopes(["docker", "docker"], ["docker", "docker"], ["docker"], ["docker"], ["docker"]);
        expect(result.workspaceWrite).toEqual(["docker"]);
        expect(result.globalWrite).toEqual(["docker"]);
    });
    it("does not re-promote an entry the save just deleted from a layer", () => {
        // The save deleted "aws" from both writes, so neither layer argument carries
        // it, yet the submission still does. "New" must mean held by no layer at save
        // start: reading it off the write lists would put the deleted entry straight
        // back into the global write and make the deletion unobservable.
        const result = splitCommandListScopes(["aws"], [], [], ["aws"], ["aws"]);
        expect(result.globalWrite).toEqual([]);
        expect(result.workspaceWrite).toEqual([]);
    });
    it("promotes an entry the dialog never displayed and no layer held", () => {
        // The user typed "aws" after the dialog opened. No layer held it and the dialog
        // never showed it, which is what makes an entry new, so it still reaches the
        // global layer. Without this case a filter that promoted nothing would pass.
        const result = splitCommandListScopes(["git", "aws"], [], ["git"], ["git"], ["git"]);
        expect(result.globalWrite).toEqual(["git", "aws"]);
    });
    it("drops a displayed entry no layer holds instead of promoting it", () => {
        // Gate on, so the dialog displayed "docker" from the workspace layer, and
        // another writer removed it before the save. The dialog holds back host
        // updates after an edit, so the submission still carries "docker" while no
        // layer holds it. Only the displayed set separates that stale entry from one
        // the user typed, and promoting it would grant a workspace entry to every
        // workspace.
        const result = splitCommandListScopes(["docker"], [], [], [], ["docker"]);
        expect(result.globalWrite).toEqual([]);
        expect(result.workspaceWrite).toEqual([]);
    });
    it("carries a held entry the dialog never displayed into its own layer", () => {
        // Gate off at display: the dialog showed no workspace entry, so "docker" is
        // absent from the displayed set although the workspace layer holds it. The
        // save has no evidence about it, so it is carried in place and never reaches
        // the global layer.
        const result = splitCommandListScopes(["docker"], ["docker"], [], ["docker"], []);
        expect(result.workspaceWrite).toEqual(["docker"]);
        expect(result.globalWrite).toEqual([]);
    });
});
describe("resolveWorkspaceWriteTarget", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        workspaceState.workspaceFolders = undefined;
    });
    it("returns the workspace-folder target when a folder value is set", () => {
        mockConfiguration({
            inspect: { key: "deniedCommands", workspaceValue: ["docker"], workspaceFolderValue: ["pnpm docker"] },
        });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
    });
    it("returns the workspace target when only a workspace value is set", () => {
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker"] } });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBe(vscode.ConfigurationTarget.Workspace);
    });
    it("returns undefined when only a global value is set, so no workspace layer is created", () => {
        mockConfiguration({ inspect: { key: "deniedCommands", globalValue: ["npm"] } });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBeUndefined();
    });
    it("returns undefined when there is no inspect result", () => {
        mockConfiguration({ inspect: undefined });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBeUndefined();
    });
    it("returns undefined when the configuration lookup throws", () => {
        vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => {
            throw new Error("configuration unavailable");
        });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBeUndefined();
    });
    it("resolves the target from a caller-supplied snapshot without reading the configuration", () => {
        // The snapshot alone picks the target. A folder value the live configuration
        // does not report still selects the folder target, so split, write, and
        // rollback share one captured state.
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker"] } });
        expect(resolveWorkspaceWriteTarget("deniedCommands", { workspaceFolderValue: ["pnpm docker"] })).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
        expect(vscode.workspace.getConfiguration).not.toHaveBeenCalled();
    });
    it("resolves the target from the configuration scoped to the first workspace folder", () => {
        const folderA = makeUri("/mock/folder-a");
        const folderB = makeUri("/mock/folder-b");
        workspaceState.workspaceFolders = [{ uri: folderA }, { uri: folderB }];
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceFolderValue: ["pnpm docker"] } });
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
        expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, folderA);
        // Only the first folder is ever in scope: reading any other folder's
        // configuration would silently target the wrong folder's settings file.
        expect(vscode.workspace.getConfiguration).not.toHaveBeenCalledWith(Package.name, folderB);
    });
    it.each([undefined, []])("falls back to an unscoped configuration when no workspace folder is open (%s)", (workspaceFolders) => {
        workspaceState.workspaceFolders = workspaceFolders;
        mockConfiguration({ inspect: { key: "deniedCommands", workspaceValue: ["docker"] } });
        // No resource means no folder value, so the folder target stays unreachable.
        expect(resolveWorkspaceWriteTarget("deniedCommands")).toBe(vscode.ConfigurationTarget.Workspace);
        expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, undefined);
    });
});
describe("workspace layer selection parity", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("reads the workspace layer when the folder value is null, matching the target it writes", () => {
        // VS Code reports `null` for a key that settings.json sets to null. That is
        // no folder override, so the read takes the workspace value and the target
        // is the workspace layer. Reading the fallback while writing the folder
        // override would save to a layer no read ever saw.
        const inspection = { workspaceFolderValue: null, workspaceValue: ["docker"] };
        expect(readCommandListScopes("deniedCommands", [], inspection).workspace).toEqual(["docker"]);
        expect(resolveWorkspaceWriteTarget("deniedCommands", inspection)).toBe(vscode.ConfigurationTarget.Workspace);
    });
    it("keeps the folder override for an explicitly empty folder value, matching the target it writes", () => {
        // An explicit `[]` is a decision to override the workspace list with
        // nothing, so both the read and the target stay on the folder layer. A
        // predicate that treated emptiness as absence would write the workspace
        // layer and leave the user's clear in place.
        const inspection = { workspaceFolderValue: [], workspaceValue: ["docker"] };
        expect(readCommandListScopes("deniedCommands", [], inspection).workspace).toEqual([]);
        expect(resolveWorkspaceWriteTarget("deniedCommands", inspection)).toBe(vscode.ConfigurationTarget.WorkspaceFolder);
    });
    // The save path's mid-save re-read asks whether the layer it writes still
    // holds a value, not which layer wins. These four states pin that per-layer
    // read: a folder override arriving is the folder layer's value, never the
    // workspace layer's disappearance.
    const layerValueCases = [
        [{ workspaceFolderValue: null, workspaceValue: ["docker"] }, undefined, ["docker"]],
        [{ workspaceFolderValue: [], workspaceValue: ["docker"] }, [], ["docker"]],
        [{ workspaceValue: ["docker"] }, undefined, ["docker"]],
        [{}, undefined, undefined],
    ];
    it.each(layerValueCases)("reads each layer's own value, so a folder override is not a workspace removal (%#)", (inspection, expectedFolder, expectedWorkspace) => {
        expect(workspaceLayerValue(inspection, "workspaceFolder")).toEqual(expectedFolder);
        expect(workspaceLayerValue(inspection, "workspace")).toEqual(expectedWorkspace);
    });
});
function mockGateConfiguration(gate) {
    const config = makeWorkspaceConfiguration();
    vi.mocked(config.get).mockReturnValue(gate);
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config);
    return config;
}
// Raw per-key layers in the shape readCommandListScopes returns them.
const listScopes = (globalList, workspaceList) => ({
    global: globalList,
    workspace: workspaceList,
    merged: [...new Set([...globalList, ...workspaceList])],
});
it("workspaceCommandListsEnabled: enables the workspace layers only when the gate configuration reads true", () => {
    vi.clearAllMocks();
    const config = mockGateConfiguration(true);
    expect(workspaceCommandListsEnabled()).toBe(true);
    expect(config.get).toHaveBeenCalledWith("workspaceCommandListsEnabled");
});
it("workspaceCommandListsEnabled: is off when the gate is unset", () => {
    vi.clearAllMocks();
    // Unset is the state of every installation that never opted in, so unset
    // must read as disabled. Treating unset as enabled would widen auto-approval
    // by default. The comparison against the declared default also ties this
    // expectation to the constant that documents the shipped default.
    const config = mockGateConfiguration(undefined);
    expect(workspaceCommandListsEnabled()).toBe(false);
    expect(workspaceCommandListsEnabled()).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED);
    expect(config.get).toHaveBeenCalledWith("workspaceCommandListsEnabled");
});
it("workspaceCommandListsEnabled: keeps the workspace layers disabled when the gate lookup throws", () => {
    vi.clearAllMocks();
    // Fail-closed: a broken configuration read must never widen what the
    // workspace layer can auto-approve.
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => {
        throw new Error("configuration unavailable");
    });
    expect(workspaceCommandListsEnabled()).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED);
    expect(workspaceCommandListsEnabled()).toBe(false);
});
// The manifest declaration makes the gate workspace-unsettable. VS Code refusing a
// workspace-layer value is platform behavior.
it("manifest: declares the gate as a default-off, application-scoped boolean", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../package.json"), "utf8"));
    const gate = manifest.contributes.configuration.properties["zoo-code.workspaceCommandListsEnabled"];
    expect(gate.type).toBe("boolean");
    expect(gate.default).toBe(false);
    expect(gate.scope).toBe("application");
});
it("manifest: declares the command-list keys at resource scope so a folder value is readable", () => {
    // An omitted scope defaults to `window`, and VS Code excludes a `window`
    // setting from per-folder configuration in a multi-root workspace. The
    // folder layer would then be unreadable at folder level. `resource` is the
    // scope that makes a per-folder value readable. The gate stays `application`
    // (asserted above), which is what keeps the feature opt-in.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../package.json"), "utf8"));
    const properties = manifest.contributes.configuration.properties;
    expect(properties["zoo-code.allowedCommands"].scope).toBe("resource");
    expect(properties["zoo-code.deniedCommands"].scope).toBe("resource");
});
it("persisted-settings schema: defaults the gate to disabled", () => {
    expect(globalSettingsSchema.parse({}).workspaceCommandListsEnabled).toBeUndefined();
    expect(globalSettingsSchema.parse({ workspaceCommandListsEnabled: true }).workspaceCommandListsEnabled).toBe(true);
    expect(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED).toBe(false);
});
it("resolveEffectiveCommandLists: hides every workspace entry, allow and deny alike, while the gate is disabled", () => {
    const effective = resolveEffectiveCommandLists(listScopes([], ["docker"]), listScopes([], ["rm"]), false);
    expect(effective.allowed).toEqual([]);
    expect(effective.denied).toEqual([]);
    expect(effective.keptWorkspaceAllow).toEqual([]);
    expect(effective.keptWorkspaceDeny).toEqual([]);
});
it("resolveEffectiveCommandLists: treats unshadowed workspace entries as the sole layer when the global layer is empty", () => {
    const effective = resolveEffectiveCommandLists(listScopes(["git"], ["docker", "aws"]), listScopes([], ["rm"]), true);
    expect(effective.allowed).toEqual(["git", "docker", "aws"]);
    expect(effective.denied).toEqual(["rm"]);
    expect(effective.keptWorkspaceAllow).toEqual(["docker", "aws"]);
    expect(effective.keptWorkspaceDeny).toEqual(["rm"]);
});
it("resolveEffectiveCommandLists: lets a global allow entry decide a command a longer workspace deny entry also matches", () => {
    // Shadowing works in both directions. A workspace deny entry cannot decide anything the
    // global allow layer covers, so it never reaches the matcher.
    const effective = resolveEffectiveCommandLists(listScopes(["git"], []), listScopes([], ["git push"]), true);
    expect(effective.allowed).toEqual(["git"]);
    expect(effective.denied).toEqual([]);
    expect(effective.keptWorkspaceDeny).toEqual([]);
});
it("resolveEffectiveCommandLists: lets a global deny entry veto a longer workspace allow entry", () => {
    const effective = resolveEffectiveCommandLists(listScopes([], ["git push"]), listScopes(["git"], []), true);
    expect(effective.allowed).toEqual([]);
    expect(effective.denied).toEqual(["git"]);
    expect(effective.keptWorkspaceAllow).toEqual([]);
});
it("resolveEffectiveCommandLists: silences every workspace deny entry behind a global wildcard allow entry", () => {
    const effective = resolveEffectiveCommandLists(listScopes(["*"], []), listScopes([], ["git push", "rm -rf"]), true);
    expect(effective.allowed).toEqual(["*"]);
    expect(effective.denied).toEqual([]);
    expect(effective.keptWorkspaceDeny).toEqual([]);
});
it("resolveEffectiveCommandLists: shadows workspace entries case-insensitively, the way the matcher matches", () => {
    const effective = resolveEffectiveCommandLists(listScopes(["Git"], ["git status"]), listScopes([], ["DOCKER"]), true);
    // "git status" is shadowed by the global allow "Git", so it never reaches the
    // matcher. "DOCKER" is a deny entry and no global entry matches it, so it is
    // kept: shadowing is per entry, and only the allow-side entry is covered.
    expect(effective.allowed).toEqual(["Git"]);
    expect(effective.denied).toEqual(["DOCKER"]);
    expect(effective.keptWorkspaceAllow).toEqual([]);
    expect(effective.keptWorkspaceDeny).toEqual(["DOCKER"]);
});
// A global entry decides every command it matches. A workspace entry applies
// only where no global entry matches, so a project file fills gaps in the
// user's policy but never outranks it. Inside one layer the longest match
// wins. Equal lengths deny, so an ambiguous case fails closed. It does not
// silently widen auto-approval. An allow win would approve commands a deny
// entry in the same layer claims. Reversing that needs a policy decision.
it("getSingleCommandDecision: resolves an equally specific allow/deny match to the deny", () => {
    // "*" matches every command but counts as length 1, so it ties the
    // one-character allow entry on "git status".
    expect(getSingleCommandDecision("git status", ["g"], ["*"])).toBe("auto_deny");
    // The same entry present in both lists ties trivially, and still denies.
    expect(getSingleCommandDecision("git push", ["git push"], ["git push"])).toBe("auto_deny");
});
// Control for the tie: specificity decides the conflict, not a blanket deny preference.
// The longer entry wins on either side.
it("getSingleCommandDecision: lets the strictly more specific entry win on either side", () => {
    expect(getSingleCommandDecision("git push origin", ["git push"], ["git"])).toBe("auto_approve");
    expect(getSingleCommandDecision("git push origin", ["git"], ["git push"])).toBe("auto_deny");
});
it("resolveEffectiveCommandLists: keeps a workspace wildcard deny alive for the commands no global entry matches", () => {
    // Composition drops a workspace entry only when a global entry covers every
    // command it could match. "*" matches commands "g" cannot, so the deny
    // survives. The global entry then decides every command it matches, and the
    // workspace deny applies where the global layer is silent.
    const effective = resolveEffectiveCommandLists(listScopes(["g"], []), listScopes([], ["*"]), true);
    expect(effective.allowed).toEqual(["g"]);
    expect(effective.denied).toEqual(["*"]);
    // Inside the global allow prefix the global layer decides. The user's own allow outranks a project wildcard deny.
    expect(getEffectiveCommandDecision("git status", effective)).toBe("auto_approve");
    // Outside the global prefix the deny matches alone, so the workspace layer decides.
    expect(getEffectiveCommandDecision("docker ps", effective)).toBe("auto_deny");
});
it("getEffectiveCommandDecision: lets a global deny decide a command a workspace wildcard allow also matches", () => {
    // The precedence is symmetric: a user deny outranks a project allow, and a
    // user allow outranks a project deny. The workspace allow still decides the
    // commands the user's layer does not match.
    const effective = resolveEffectiveCommandLists(listScopes([], ["*"]), listScopes(["g"], []), true);
    expect(getEffectiveCommandDecision("git status", effective)).toBe("auto_deny");
    expect(getEffectiveCommandDecision("docker ps", effective)).toBe("auto_approve");
});
it("getEffectiveCommandDecision: lets the workspace layer decide when no global entry matches", () => {
    // The global layers say nothing about "rm", so the kept workspace deny
    // decides it. The global allow still decides the commands it matches. A
    // global entry that matches nothing leaves the workspace layer in charge.
    const effective = resolveEffectiveCommandLists(listScopes(["git"], []), listScopes([], ["rm"]), true);
    expect(getEffectiveCommandDecision("git status", effective)).toBe("auto_approve");
    expect(getEffectiveCommandDecision("rm -rf tmp", effective)).toBe("auto_deny");
});
it("getEffectiveCommandDecision: keeps within-layer conflict resolution in each layer", () => {
    // Within the workspace layer an equal-length allow/deny conflict still
    // denies: layer precedence orders the layers, not the entries of a layer.
    const inWorkspace = resolveEffectiveCommandLists(listScopes([], ["g"]), listScopes([], ["*"]), true);
    expect(getEffectiveCommandDecision("git status", inWorkspace)).toBe("auto_deny");
    // The same holds within the global layer: the wildcard deny ties the
    // one-character allow there too.
    const inGlobal = resolveEffectiveCommandLists(listScopes(["g"], []), listScopes(["*"], []), true);
    expect(getEffectiveCommandDecision("git status", inGlobal)).toBe("auto_deny");
});
// Command-branch enforcement composes its allow/deny pair from the raw global
// layers at the folder the task cwd resolves to. A task in another root is
// judged by that root's lists, not the window's first folder. The
// window-scoped pair on the state stays what the dialog displays.
function openMultiRootWindow() {
    const folderA = makeUri("/mock/folder-a");
    const folderB = makeUri("/mock/folder-b");
    workspaceState.workspaceFolders = [{ uri: folderA }, { uri: folderB }];
    workspaceState.foldersByPath.set(folderA.fsPath, folderA);
    workspaceState.foldersByPath.set(folderB.fsPath, folderB);
    return { folderA, folderB };
}
// Scripts each folder's configuration independently so the test can tell
// which folder's settings the enforcement path actually read.
function mockFolderConfigurations(scripts) {
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation((_section, scope) => {
        const entry = scripts[scope && "fsPath" in scope ? scope.fsPath : ""];
        const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: entry?.gate ?? false });
        vi.mocked(config.inspect).mockImplementation((key) => {
            const layer = key === "deniedCommands" ? entry?.deny : key === "allowedCommands" ? entry?.allow : undefined;
            return layer ? { key, workspaceFolderValue: layer } : undefined;
        });
        return config;
    });
}
// Scripts each folder's user-level layers and workspace layer independently.
// The gate and the folder layers keep the `mockFolderConfigurations` shape, and
// the user-level layers are the values the composition must read live. A
// throwing entry stands for a configuration that cannot be read at all. The
// shipped defaults are scripted separately because an absent user layer and a
// deleted one are told apart only by comparing the state copy against them.
function mockFolderConfigurationsWithUserLayers(scripts) {
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation((_section, scope) => {
        const entry = scripts[scope && "fsPath" in scope ? scope.fsPath : ""];
        if (entry?.throws) {
            throw new Error("configuration unavailable");
        }
        const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: entry?.gate ?? false });
        vi.mocked(config.inspect).mockImplementation((key) => {
            const layer = key === "deniedCommands" ? entry?.deny : key === "allowedCommands" ? entry?.allow : undefined;
            const userLayer = key === "deniedCommands"
                ? entry?.userDeny
                : key === "allowedCommands"
                    ? entry?.userAllow
                    : undefined;
            const defaultValue = key === "deniedCommands"
                ? entry?.defaultDeny
                : key === "allowedCommands"
                    ? entry?.defaultAllow
                    : undefined;
            return { key, globalValue: userLayer, workspaceFolderValue: layer, defaultValue };
        });
        return config;
    });
}
// Raw global layers are empty, so every decision comes from the folder layer
// and can only be right for one folder. The baked pair on the state holds
// values no folder composes, so a check that consumes it decides differently.
const taskFolderState = (bakedAllowed) => ({
    ...baseState,
    alwaysAllowExecute: true,
    allowedCommands: bakedAllowed,
    deniedCommands: [],
    globalAllowedCommands: [],
    globalDeniedCommands: [],
});
it("checkAutoApproval command: enforces the deny entries of the folder the task's cwd resolves to", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // Folder A denies "echo" and folder B denies "rm". The task runs in B.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["echo"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    // The baked pair would approve exactly what folder B's layer denies.
    const result = await checkAutoApproval({
        state: taskFolderState(["rm"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "rm file",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "rm file", pattern: "rm" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, folderB);
});
it("checkAutoApproval command: does not apply another root's deny entries to a task outside it", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["echo"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    // "echo" is denied only in the first folder, so judging this B-rooted task
    // there would deny it. Nothing allows it, so the decision is the plain prompt.
    const result = await checkAutoApproval({
        state: taskFolderState(["echo"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: does not apply the first folder's allow list to a cwd naming no workspace root", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // Folder A's layer allows "echo". The cwd names a removed or relocated
    // folder, so no folder's layer may decide. Consuming folder A's allow entry
    // would approve a command that runs outside every workspace folder. Only the
    // empty global layers judge it. The composed list carries "echo", so a check
    // that fell back to it would approve the command and fail this test.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: [], allow: ["echo"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    const result = await checkAutoApproval({
        state: taskFolderState(["echo"]),
        cwd: "/mock/removed-folder",
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: composes a command without a cwd from the global entries and the first folder's list when both raw layers are present", async () => {
    vi.clearAllMocks();
    // With both raw layers set, the command branch re-composes and ignores the
    // baked pair. An absent cwd keeps the first-folder configuration, so two
    // witnesses apply. The raw global allow entry decides "echo hi". A check that
    // used the baked pair would find no match and fall to the prompt. Folder A's
    // deny entry decides "date -u". A composition that skipped the folder
    // configuration would fall to the prompt. The scope assertions pin which
    // folder's configuration the composition read.
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["date"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    const state = {
        ...taskFolderState(["baked"]),
        globalAllowedCommands: ["echo"],
        globalDeniedCommands: ["rm"],
    };
    const globalWitness = await checkAutoApproval({ state, ask: "command", text: "echo hi" });
    expect(globalWitness).toEqual({ decision: "approve" });
    // Neither global layer shadows "date", so only folder A's list can deny it. The
    // outcome names the folder whose configuration decided.
    const folderWitness = await checkAutoApproval({ state, ask: "command", text: "date -u" });
    expect(folderWitness).toEqual({
        decision: "deny",
        autoDeny: { kind: "denylist", command: "date -u", pattern: "date" },
    });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, folderA);
    // Reading folder B instead would judge the command against a folder the window never defaults to.
    expect(vscode.workspace.getConfiguration).not.toHaveBeenCalledWith(Package.name, folderB);
});
it("checkAutoApproval command: still lets a global deny entry veto a command whose cwd names no workspace root", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // The global-only composition keeps the global layers authoritative. An unmatched cwd
    // drops only the workspace layer, never the global deny.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["rm"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState([]), globalDeniedCommands: ["echo"] },
        cwd: "/mock/removed-folder",
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
});
it("checkAutoApproval command: keeps the first-folder composition for a blank cwd", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // A blank cwd means no cwd, not an unmatched cwd. It keeps the first-folder configuration.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["echo"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    const result = await checkAutoApproval({
        state: taskFolderState([]),
        cwd: "",
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
});
it("checkAutoApproval command: treats a throwing workspace-folder lookup as a cwd naming no folder", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // The lookup guard keeps a broken lookup from failing the decision. The
    // degradation must be the global-only composition, not a first-folder guess,
    // which matches the fail-closed direction of an unmatched cwd. The double
    // throws once, so a leak cannot change later tests.
    workspaceState.throwsOnFoldersRead = true;
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: [], allow: ["echo"] },
        [folderB.fsPath]: { gate: true, deny: ["rm"] },
    });
    const result = await checkAutoApproval({
        state: taskFolderState([]),
        cwd: folderA.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: in a single-folder window reads exactly the same configuration as before", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    workspaceState.foldersByPath.delete(makeUri("/mock/folder-b").fsPath);
    // The one open folder is both the task folder and the first folder, so the resolved
    // scope and the no-arg default name the same resource.
    mockFolderConfigurations({ [folderA.fsPath]: { gate: true, deny: ["echo"] } });
    const result = await checkAutoApproval({
        state: taskFolderState(["echo"]),
        cwd: folderA.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, folderA);
});
it("checkAutoApproval command: enforces the deny entries of a filesystem-root workspace folder", async () => {
    vi.clearAllMocks();
    // A window opened on the filesystem root ("/" or the Windows drive root) is
    // a workspace folder whose children must still resolve to it. Failed
    // containment there would drop the root's deny entries without a warning.
    const rootPath = path.parse(process.cwd()).root;
    const rootUri = makeUri(rootPath);
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    workspaceState.foldersByPath.set(rootPath, rootUri);
    mockFolderConfigurations({ [rootPath]: { gate: true, deny: ["echo"] } });
    const result = await checkAutoApproval({
        // Empty raw global layers: only the root folder's layer can decide.
        state: taskFolderState([]),
        cwd: path.join(rootPath, "srv"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, rootUri);
});
// Enforcement decides a command through the layer split the composition
// carries. Where a global entry matches, the global layer decides. The
// workspace layer decides only the commands no global entry matches. A
// single-character global entry ties a workspace wildcard entry in the merged
// pair, so a merged-pair matcher cannot reproduce that precedence. These
// cases pin it through the public enforcement boundary.
const layeredState = (globalAllow, globalDeny = []) => ({
    ...taskFolderState(["baked"]),
    globalAllowedCommands: globalAllow,
    globalDeniedCommands: globalDeny,
});
it("checkAutoApproval command: lets a global allow entry decide a command a workspace wildcard deny also matches", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["*"] },
        [folderB.fsPath]: { gate: true, deny: ["*"] },
    });
    const result = await checkAutoApproval({
        state: layeredState(["g"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "git status",
    });
    // The project wildcard deny matches "git status" too, but the user's allow entry
    // matches it, so the global layer approves.
    expect(result).toEqual({ decision: "approve" });
});
it("checkAutoApproval command: lets the workspace wildcard deny decide the commands no global entry matches", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["*"] },
        [folderB.fsPath]: { gate: true, deny: ["*"] },
    });
    const result = await checkAutoApproval({
        state: layeredState(["g"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "docker ps",
    });
    // "docker ps" matches no global entry, so the kept workspace deny decides it. The
    // global allow of "g" fills no gap here.
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "docker ps", pattern: "*" } });
});
it("checkAutoApproval command: lets a global deny entry veto a command a workspace wildcard allow also matches", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, allow: ["*"] },
        [folderB.fsPath]: { gate: true, allow: ["*"] },
    });
    const state = layeredState([], ["g"]);
    const denied = await checkAutoApproval({ state, cwd: folderB.fsPath, ask: "command", text: "git status" });
    expect(denied).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "git status", pattern: "g" } });
    // The precedence is symmetric: outside the global deny's prefix the project wildcard allow still decides.
    const allowed = await checkAutoApproval({ state, cwd: folderB.fsPath, ask: "command", text: "docker ps" });
    expect(allowed).toEqual({ decision: "approve" });
});
it("checkAutoApproval command: keeps the global-only degradation for a cwd naming no root under the layered composition", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["*"] },
        [folderB.fsPath]: { gate: true, deny: ["*"] },
    });
    const state = layeredState(["g"]);
    const globalWitness = await checkAutoApproval({
        state,
        cwd: "/mock/removed-folder",
        ask: "command",
        text: "git status",
    });
    expect(globalWitness).toEqual({ decision: "approve" });
    // An unmatched cwd drops the workspace layer, which must not promote the
    // command to an approval. With no global match, the plain prompt stands.
    const unmatched = await checkAutoApproval({
        state,
        cwd: "/mock/removed-folder",
        ask: "command",
        text: "docker ps",
    });
    expect(unmatched).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: decides a command in a filesystem-root workspace folder by both layers", async () => {
    vi.clearAllMocks();
    // The root folder's deny must reach enforcement for a child cwd, because
    // containment keeps the layer. The global layer still outranks it on a match.
    const rootPath = path.parse(process.cwd()).root;
    const rootUri = makeUri(rootPath);
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    workspaceState.foldersByPath.set(rootPath, rootUri);
    mockFolderConfigurations({ [rootPath]: { gate: true, deny: ["*"] } });
    const state = layeredState(["g"]);
    const cwd = path.join(rootPath, "srv");
    const globalWitness = await checkAutoApproval({ state, cwd, ask: "command", text: "git status" });
    expect(globalWitness).toEqual({ decision: "approve" });
    const folderWitness = await checkAutoApproval({ state, cwd, ask: "command", text: "docker ps" });
    expect(folderWitness).toEqual({
        decision: "deny",
        autoDeny: { kind: "denylist", command: "docker ps", pattern: "*" },
    });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, rootUri);
});
// Enforcement reads the user-level layer live. The state copy is what activation
// seeded, so it is stale the moment the user edits their own settings.json.
// These cases pin both halves: the live value decides when it can be read, and
// the state copy decides when it cannot.
it("checkAutoApproval command: enforces a user-level deny the state copy does not hold, over a workspace allow", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // The state copy was seeded before the user added "docker" to their own
    // deniedCommands, so it holds no deny. The repository's committed allow holds
    // "docker". Reading the live layer is what lets the user's deny decide.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, userDeny: ["docker"], allow: ["docker"] },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState(["docker"]), globalAllowedCommands: [], globalDeniedCommands: [] },
        cwd: folderA.fsPath,
        ask: "command",
        text: "docker ps",
    });
    expect(result).toEqual({
        decision: "deny",
        autoDeny: { kind: "denylist", command: "docker ps", pattern: "docker" },
    });
});
it("checkAutoApproval command: takes the live user-level allow over a stale state copy", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // The state copy still holds an allow the user has since removed, and no deny
    // matches. Only the live layer decides, so a check that consumed the copy
    // would approve a command the user's current settings leave to the prompt.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, userAllow: [], deny: [] },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState([]), globalAllowedCommands: ["echo"], globalDeniedCommands: [] },
        cwd: folderA.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: falls back to the state copy when the user-level lookup throws", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // An unreadable configuration must not widen approvals. The state copy's deny
    // is the only rule left, and it decides, exactly as it did before the live read.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, throws: true },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState([]), globalAllowedCommands: [], globalDeniedCommands: ["docker"] },
        cwd: folderA.fsPath,
        ask: "command",
        text: "docker ps",
    });
    expect(result).toEqual({
        decision: "deny",
        autoDeny: { kind: "denylist", command: "docker ps", pattern: "docker" },
    });
});
it("checkAutoApproval command: stops approving a removed user allow list after the key is deleted", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // The user deleted allowedCommands from their own settings. The layer reports
    // no value and the shipped default still does, so the state copy is the only
    // record of the removed list. It differs from the default, which is what marks
    // it as a removed list rather than a seeded one, so it may not approve.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, defaultAllow: ["git log", "git diff", "git show"] },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState([]), globalAllowedCommands: ["echo"], globalDeniedCommands: [] },
        cwd: folderA.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: keeps the state copy's approvals when the user never set the key", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // No user layer, and the copy still equals the shipped default, so the copy is
    // the value activation seeded. Equality is the whole difference from a removed
    // list, and it keeps the seeded approvals in force.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, defaultAllow: ["git log", "git diff", "git show"] },
    });
    const state = {
        ...taskFolderState([]),
        globalAllowedCommands: ["git log", "git diff", "git show"],
        globalDeniedCommands: [],
    };
    expect(await checkAutoApproval({ state, cwd: folderA.fsPath, ask: "command", text: "git log" })).toEqual({
        decision: "approve",
    });
    expect(await checkAutoApproval({ state, cwd: folderA.fsPath, ask: "command", text: "echo hi" })).toEqual({
        decision: "ask",
    });
});
it("checkAutoApproval command: keeps the state copy's deny entries when the user-level deny key is absent", async () => {
    vi.clearAllMocks();
    const { folderA } = openMultiRootWindow();
    workspaceState.workspaceFolders = [{ uri: folderA }];
    // The deny key ships empty, so deciding an absent deny key the way an absent
    // allow key is decided would approve what the copy still denies. An absent deny
    // key is also what a half-failed write leaves behind after its state half
    // landed, so the copy stays authoritative.
    mockFolderConfigurationsWithUserLayers({
        [folderA.fsPath]: { gate: true, defaultDeny: [] },
    });
    const result = await checkAutoApproval({
        state: { ...taskFolderState([]), globalAllowedCommands: [], globalDeniedCommands: ["docker"] },
        cwd: folderA.fsPath,
        ask: "command",
        text: "docker ps",
    });
    expect(result).toEqual({
        decision: "deny",
        autoDeny: { kind: "denylist", command: "docker ps", pattern: "docker" },
    });
});
it("checkAutoApproval command: decides each sub-command of a chain by its own matching layer", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true, deny: ["*"] },
        [folderB.fsPath]: { gate: true, deny: ["*"] },
    });
    const result = await checkAutoApproval({
        state: layeredState(["g"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "git status && docker ps",
    });
    // Chain aggregation holds across layers: any denial denies the whole command.
    // Each sub-command is still decided by its own layer. The global allow
    // approves "git status" and the workspace wildcard denies "docker ps", and
    // the denial names the denied sub-command.
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "docker ps", pattern: "*" } });
});
it("checkAutoApproval command: denies a mixed allow/deny chain when one sub-command is unapproved under blanket", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // The folder layers stay empty: no deny entry may decide the chain, so
    // only the all-sub-commands rule can keep it unapproved.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: true },
        [folderB.fsPath]: { gate: true },
    });
    // One sub-command approved and one not, so only that rule denies the chain. An
    // any-match rule would approve it on "git status".
    const blanket = await checkAutoApproval({
        state: { ...layeredState(["git"]), alwaysDenyUnapprovedCommands: true },
        cwd: folderB.fsPath,
        ask: "command",
        text: "git status && docker ps",
    });
    expect(blanket).toEqual({ decision: "deny", autoDeny: { kind: "not_allowlisted", command: "docker ps" } });
    // Without blanket the same chain falls to the plain prompt.
    const prompt = await checkAutoApproval({
        state: layeredState(["git"]),
        cwd: folderB.fsPath,
        ask: "command",
        text: "git status && docker ps",
    });
    expect(prompt).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: ignores a workspace allow entry while the gate is off", async () => {
    vi.clearAllMocks();
    const { folderA, folderB } = openMultiRootWindow();
    // The gate is off in both folders. The folder configuration is read, but its allow
    // entry must not reach the effective lists.
    mockFolderConfigurations({
        [folderA.fsPath]: { gate: false },
        [folderB.fsPath]: { gate: false, allow: ["echo"] },
    });
    // The raw global layers keep the layered composition selected. They are empty, so the
    // gated-off workspace entry is the only entry that could allow "echo".
    const result = await checkAutoApproval({
        state: layeredState([], []),
        cwd: folderB.fsPath,
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
// The layered aggregator also owns the chain parsing, redirect sanitization,
// substitution veto, and deny reporting of the flat matcher. Enforcement
// selects it whenever both raw global lists are present, whatever the gate.
// A fixture without them exercises the fallback, and a regression in the
// layered copy would pass unnoticed.
it("checkAutoApproval command: approves a blank command under the layered composition", async () => {
    vi.clearAllMocks();
    // A whitespace-only command parses to zero sub-commands, and the layered
    // aggregator approves it before any chain logic. Pinning that on the
    // raw-lists path keeps the blanket branch from marking it unapproved.
    const state = layeredState([], []);
    expect(await checkAutoApproval({ state, ask: "command", text: "   " })).toEqual({ decision: "approve" });
    expect(await checkAutoApproval({
        state: { ...state, alwaysDenyUnapprovedCommands: true },
        ask: "command",
        text: "   ",
    })).toEqual({ decision: "approve" });
});
it("checkAutoApproval command: denies a malformed command under blanket and prompts without it", async () => {
    vi.clearAllMocks();
    // "sh" is allowlisted, so only the syntax-error detection of the layered path can
    // stop an auto-approval of the unterminated quote.
    const state = layeredState(["sh"]);
    expect(await checkAutoApproval({ state, ask: "command", text: "sh -c 'echo a" })).toEqual({ decision: "ask" });
    const result = await checkAutoApproval({
        state: { ...state, alwaysDenyUnapprovedCommands: true },
        ask: "command",
        text: "sh -c 'echo a",
    });
    expect(result).toEqual({
        decision: "deny",
        autoDeny: expect.objectContaining({
            kind: "malformed_command",
            command: "sh -c 'echo a",
            parseError: expect.stringContaining("unterminated"),
        }),
    });
});
it("checkAutoApproval command: matches a 2>&1 redirect sub-command on its sanitized form", async () => {
    vi.clearAllMocks();
    // The redirect token survives command splitting, so the aggregator strips it
    // before deciding. The deny case pins both halves: the verdict as if the
    // redirect were absent, and the sanitized text as the reported sub-command.
    const allowed = await checkAutoApproval({
        state: layeredState(["git"]),
        ask: "command",
        text: "git status 2>&1",
    });
    expect(allowed).toEqual({ decision: "approve" });
    const denied = await checkAutoApproval({
        state: layeredState([], ["git"]),
        ask: "command",
        text: "git status 2>&1",
    });
    expect(denied).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "git status", pattern: "git" } });
});
it("checkAutoApproval command: never auto-approves an allowed command containing a command substitution", async () => {
    vi.clearAllMocks();
    // Every sub-command is allowlisted, so only the chain-wide substitution veto can keep
    // this command off the auto-approve side.
    const state = layeredState(["cat"]);
    expect(await checkAutoApproval({ state, ask: "command", text: "cat <<<$(whoami)" })).toEqual({ decision: "ask" });
    const result = await checkAutoApproval({
        state: { ...state, alwaysDenyUnapprovedCommands: true },
        ask: "command",
        text: "cat <<<$(whoami)",
    });
    expect(result).toEqual({
        decision: "deny",
        autoDeny: { kind: "dangerous_substitution", command: "cat <<<$(whoami)" },
    });
});
it("checkAutoApproval command: reports the denied pattern in the case the user stored", async () => {
    vi.clearAllMocks();
    // Matching ignores case. The reported pattern must be the stored entry, not
    // the lower-cased match, so the denial names what the user's list holds.
    const result = await checkAutoApproval({
        state: layeredState([], ["RM"]),
        ask: "command",
        text: "rm file",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "rm file", pattern: "RM" } });
});
it("checkAutoApproval command: reports the denied sub-command of a chain in its sanitized form", async () => {
    vi.clearAllMocks();
    // The denied index selects the reported sub-command from the sanitized list.
    // Here that is the second sub-command and the redirect-stripped text.
    const result = await checkAutoApproval({
        state: layeredState(["git"], ["RM"]),
        ask: "command",
        text: "git status && Rm file 2>&1",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "Rm file", pattern: "RM" } });
});
// A directory symlink on Windows needs developer mode or elevation. A junction
// needs neither, and realpath resolves it like a POSIX link, so the fixture
// tries a symlink first and then a junction. Where neither works, the
// real-filesystem test is skipped and the scripted tests still pin the logic.
function createDirectoryLink(target, linkPath) {
    try {
        fs.symlinkSync(target, linkPath, "dir");
    }
    catch {
        fs.symlinkSync(target, linkPath, "junction");
    }
}
function canCreateDirectoryLink() {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-scope-link-probe-"));
    try {
        const target = path.join(probeDir, "target");
        fs.mkdirSync(target);
        createDirectoryLink(target, path.join(probeDir, "link"));
        return true;
    }
    catch {
        return false;
    }
    finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
    }
}
const directoryLinksAvailable = canCreateDirectoryLink();
// The root-side fallback runs after the registered paths match nothing. These
// tests steer resolution through the double and keep the registry lists
// independent of resolution. The reset here also stops the scripted behavior
// from leaking into the manifest reads and the other lookup tests.
afterEach(() => {
    workspaceState.workspaceFolders = undefined;
    workspaceState.foldersByPath.clear();
    vi.mocked(fs.realpathSync).mockImplementation((target) => String(target));
});
it.skipIf(!directoryLinksAvailable)("checkAutoApproval command: applies a symlinked workspace root's folder layer to a cwd in the root's real path", async () => {
    vi.clearAllMocks();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-scope-link-root-"));
    try {
        const realRoot = path.join(baseDir, "real-root");
        const taskDir = path.join(realRoot, "sub");
        fs.mkdirSync(realRoot);
        fs.mkdirSync(taskDir);
        const link = path.join(baseDir, "link-to-root");
        createDirectoryLink(realRoot, link);
        const linkUri = makeUri(link);
        // The registry holds the link, because the folder was opened through it. The
        // registered paths match nothing, so only the root's real path connects them.
        workspaceState.workspaceFolders = [{ uri: linkUri }];
        workspaceState.foldersByPath.set(link, linkUri);
        // One delegate covers every call the lookup makes against this link.
        vi.mocked(fs.realpathSync).mockImplementation((target) => realPath(String(target)));
        // The configuration is scripted for the registry entry, not the real path.
        // Folder-scoped settings resolve against what VS Code opened.
        mockFolderConfigurations({ [link]: { gate: true, allow: ["echo"] } });
        const result = await checkAutoApproval({
            // Empty raw global layers: only the link folder's layer can
            // decide.
            state: taskFolderState([]),
            cwd: realPath(taskDir),
            ask: "command",
            text: "echo hi",
        });
        expect(result).toEqual({ decision: "approve" });
        expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, linkUri);
    }
    finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
it("commandListFolderForResource: drops the folder layer when a registered root's real path cannot be resolved", () => {
    vi.clearAllMocks();
    const rootPath = path.join(path.sep + "mock", "broken-root");
    const rootUri = makeUri(rootPath);
    // A relocated or deleted root has no real path, so its registered path is all
    // that is left. That path bounds the cwd, so the root may own it. Nothing
    // confirms it does, and no other root may decide instead.
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === rootPath) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    expect(commandListFolderForResource(path.join(rootPath, "sub"))).toBeUndefined();
});
it("commandListFolderForResource: an unresolvable root keeps an enclosing root from claiming the cwd", () => {
    vi.clearAllMocks();
    // The inner root is registered but cannot be resolved. The outer root
    // contains the cwd lexically, so a lookup that skipped the failed candidate
    // would hand the cwd to the outer folder and apply its list.
    const outerRoot = path.join(path.sep + "mock");
    const innerRoot = path.join(outerRoot, "inner");
    const outerUri = makeUri(outerRoot);
    const innerUri = makeUri(innerRoot);
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: innerUri }];
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === innerRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    expect(commandListFolderForResource(path.join(innerRoot, "sub"))).toBeUndefined();
});
it("commandListFolderForResource: a broken link's resolved parent keeps an enclosing root from claiming the cwd", () => {
    vi.clearAllMocks();
    // The inner root was opened at a link's path. The link is gone, so its real
    // path cannot be resolved, but its parent still resolves and bounds the cwd
    // of the directory the link pointed into. The inner root therefore may own
    // the cwd, and the enclosing root must not claim it.
    const outerRoot = path.sep + "mock";
    const linkRoot = path.join(outerRoot, "link");
    const outerUri = makeUri(outerRoot);
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: makeUri(linkRoot) }];
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === linkRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    expect(commandListFolderForResource(path.join(outerRoot, "inner", "sub"))).toBeUndefined();
});
it("checkAutoApproval command: a broken link's resolved parent keeps an enclosing root's allow from deciding", async () => {
    vi.clearAllMocks();
    // The enforcement counterpart of the case above. The link's parent bounds
    // the cwd, so the inner root may own it. The enclosing root resolves and
    // allows the command, but it must not decide for a directory the inner root
    // may own: that would approve what the inner folder's deny would block.
    const outerRoot = path.sep + "mock";
    const linkRoot = path.join(outerRoot, "link");
    const outerUri = makeUri(outerRoot);
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: makeUri(linkRoot) }];
    workspaceState.foldersByPath.set(outerRoot, outerUri);
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === linkRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    mockFolderConfigurations({ [outerRoot]: { gate: true, allow: ["echo"] } });
    const result = await checkAutoApproval({
        // Empty raw global layers: only a folder layer could approve.
        state: taskFolderState([]),
        cwd: path.join(outerRoot, "inner", "sub"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("commandListFolderForResource: an unrelated unresolvable root later in folder order cannot weaken a deeper claim", async () => {
    vi.clearAllMocks();
    // Two roots cannot be resolved and a third, shallower one can. The deep
    // dangling root bounds the cwd, so it may own it; the unrelated dangling
    // root does not bound the cwd, and only its parent does. Keeping the last
    // claim would let that unrelated root hand the cwd to the resolving root,
    // whose allow would then approve what the deep root's deny may block.
    const healthyRoot = path.join(path.sep + "mock", "healthy-root");
    const deepRoot = path.join(healthyRoot, "inner");
    const unrelatedRoot = path.join(path.sep + "mock", "other");
    const healthyUri = makeUri(healthyRoot);
    workspaceState.workspaceFolders = [{ uri: makeUri(deepRoot) }, { uri: makeUri(unrelatedRoot) }, { uri: healthyUri }];
    workspaceState.foldersByPath.set(healthyRoot, healthyUri);
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === deepRoot || String(target) === unrelatedRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    expect(commandListFolderForResource(path.join(deepRoot, "sub"))).toBeUndefined();
    // The enforcement counterpart: the resolving root allows the command, but a
    // directory the deep root may own must not be approved on its word.
    mockFolderConfigurations({ [healthyRoot]: { gate: true, allow: ["echo"] } });
    const result = await checkAutoApproval({
        // Empty raw global layers: only a folder layer could approve.
        state: taskFolderState([]),
        cwd: path.join(deepRoot, "sub"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("checkAutoApproval command: keeps a healthy folder's deny when an unrelated registered root cannot be resolved", async () => {
    vi.clearAllMocks();
    // The root that owns the cwd resolves. The other root cannot, and its
    // registered path cannot bound the cwd either, so it cannot own it. One
    // failing root therefore says nothing about this cwd, and the folder that
    // does own it keeps its deny.
    const healthyRoot = path.join(path.sep + "mock", "healthy-root");
    const brokenRoot = path.join(path.sep + "mock", "broken-root");
    const healthyUri = makeUri(healthyRoot);
    workspaceState.workspaceFolders = [{ uri: healthyUri }, { uri: makeUri(brokenRoot) }];
    workspaceState.foldersByPath.set(healthyRoot, healthyUri);
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === brokenRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    mockFolderConfigurations({ [healthyRoot]: { gate: true, deny: ["echo"] } });
    const result = await checkAutoApproval({
        // The baked pair would approve exactly what the healthy folder denies.
        state: taskFolderState(["echo"]),
        cwd: path.join(healthyRoot, "sub"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, healthyUri);
});
it("checkAutoApproval command: keeps an unresolvable root that may hold the cwd from falling through to an enclosing root's allow", async () => {
    vi.clearAllMocks();
    // The inverse of the case above, and the reason an unresolvable root is not
    // simply skipped. The inner root's registered path bounds the cwd, so it may
    // own it. The enclosing root resolves and allows the command, but it must not
    // decide for a directory the inner root may own: that would approve what the
    // inner folder's deny would block.
    const outerRoot = path.sep + "mock";
    const innerRoot = path.join(outerRoot, "inner");
    const outerUri = makeUri(outerRoot);
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: makeUri(innerRoot) }];
    workspaceState.foldersByPath.set(outerRoot, outerUri);
    vi.mocked(fs.realpathSync).mockImplementation((target) => {
        if (String(target) === innerRoot) {
            throw new Error("ENOENT: no such file or directory");
        }
        return String(target);
    });
    mockFolderConfigurations({ [outerRoot]: { gate: true, allow: ["echo"] } });
    const result = await checkAutoApproval({
        // Empty raw global layers: only a folder layer could approve.
        state: taskFolderState([]),
        cwd: path.join(innerRoot, "sub"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "ask" });
});
it("commandListFolderForResource: a path inside no root stays unmatched", () => {
    vi.clearAllMocks();
    const rootPath = path.join(path.sep + "mock", "root");
    workspaceState.workspaceFolders = [{ uri: makeUri(rootPath) }];
    // The sibling "root-two" shares "root" as a string prefix. Only the separator guard keeps it outside the root.
    expect(commandListFolderForResource(path.join(path.sep + "mock", "root-two", "x"))).toBeUndefined();
    expect(commandListFolderForResource(path.join(path.sep + "mock", "elsewhere"))).toBeUndefined();
});
it("commandListFolderForResource: matches a cwd equal to the root's real path", () => {
    vi.clearAllMocks();
    workspaceState.foldersByPath.clear();
    const rootPath = path.join(path.sep + "mock", "root");
    const registeredPath = path.join(path.sep + "mock", "root-link");
    const rootUri = makeUri(registeredPath);
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    vi.mocked(fs.realpathSync).mockImplementation((target) => String(target) === registeredPath ? rootPath : String(target));
    expect(commandListFolderForResource(rootPath)).toBe(rootUri);
});
it("commandListFolderForResource: matches a cwd inside a filesystem-root workspace folder", () => {
    vi.clearAllMocks();
    // A filesystem root ("/" on POSIX, "C:\" on Windows) is a legal workspace
    // folder and already ends in a separator. A second separator would stop every
    // child path from matching, which drops that folder's command-list layer.
    const rootPath = path.parse(process.cwd()).root;
    const rootUri = makeUri(rootPath);
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    expect(commandListFolderForResource(path.join(rootPath, "srv", "app"))).toBe(rootUri);
    // The root itself remains a match through the equality branch.
    expect(commandListFolderForResource(rootPath)).toBe(rootUri);
});
it("commandListFolderForResource: matches a child of a folder registered with a trailing separator", () => {
    vi.clearAllMocks();
    // A registered path can end in a separator. Containment must then treat the
    // separated root as its own child prefix instead of adding a second one.
    const rootPath = path.join(path.sep, "mock", "root") + path.sep;
    const rootUri = makeUri(rootPath);
    workspaceState.workspaceFolders = [{ uri: rootUri }];
    expect(commandListFolderForResource(path.join(rootPath, "sub"))).toBe(rootUri);
});
it("commandListFolderForResource: returns undefined when no workspace folder is open", () => {
    vi.clearAllMocks();
    workspaceState.foldersByPath.clear();
    workspaceState.workspaceFolders = undefined;
    expect(commandListFolderForResource(path.join(path.sep + "mock", "root"))).toBeUndefined();
});
it("commandListFolderForResource: compares the cwd to the root's real path case-sensitively", () => {
    vi.clearAllMocks();
    workspaceState.workspaceFolders = [{ uri: makeUri(path.join(path.sep + "mock", "Root")) }];
    // Both sides arrive canonical, so their case agrees wherever the comparison applies.
    // Folding case here could match a root the filesystem keeps distinct.
    expect(commandListFolderForResource(path.join(path.sep + "mock", "root", "sub"))).toBeUndefined();
});
it("commandListFolderForResource: returns the registry Uri of the deepest matching root", () => {
    vi.clearAllMocks();
    const outerRoot = path.sep + "mock";
    const innerRegistered = path.join(outerRoot, "inner-real");
    const innerReal = path.join(outerRoot, "inner");
    const outerUri = makeUri(outerRoot);
    const innerUri = makeUri(innerRegistered);
    // Order matters: the outer root is seen first, so a lookup that returns the first match decides differently.
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: innerUri }];
    vi.mocked(fs.realpathSync).mockImplementation((target) => String(target) === innerRegistered ? innerReal : String(target));
    const result = commandListFolderForResource(path.join(innerReal, "sub"));
    // Object identity against the registry entry pins both halves: the deepest
    // root won, and the result is the registered Uri. Folder-scoped configuration
    // resolves against the registry. The registered Uri is the one that must come
    // back, not the canonicalized path.
    expect(result).toBe(innerUri);
    expect(result?.fsPath).toBe(innerRegistered);
});
it("commandListFolderForResource: returns the deepest matching root when it is registered before the shallower root", () => {
    vi.clearAllMocks();
    // The reverse registration order of the test above. The deepest-wins rule is
    // a comparison, not a scan order, so it holds whichever root the registry
    // lists first. A lookup that kept the last candidate would return the outer
    // root here.
    const outerRoot = path.sep + "mock";
    const innerReal = path.join(outerRoot, "inner");
    const outerUri = makeUri(outerRoot);
    const innerUri = makeUri(innerReal);
    workspaceState.workspaceFolders = [{ uri: innerUri }, { uri: outerUri }];
    expect(commandListFolderForResource(path.join(innerReal, "sub"))).toBe(innerUri);
});
it("checkAutoApproval command: judges a cwd inside a deeper root by that root's layer when the deeper root is registered first", async () => {
    vi.clearAllMocks();
    // The enforcement consequence of the deepest-wins rule, with the other
    // registration order. The deeper root comes first, so a lookup that returns
    // the last match would enforce the outer folder's list. The outer entry
    // allows what the deeper entry denies, so the decision names the winner.
    const outerRoot = path.sep + "mock";
    const outerUri = makeUri(outerRoot);
    const innerReal = path.join(outerRoot, "inner");
    const innerUri = makeUri(innerReal);
    workspaceState.workspaceFolders = [{ uri: innerUri }, { uri: outerUri }];
    workspaceState.foldersByPath.set(outerRoot, outerUri);
    mockFolderConfigurations({
        [outerRoot]: { gate: true, allow: ["echo"] },
        [innerReal]: { gate: true, deny: ["echo"] },
    });
    const result = await checkAutoApproval({
        // Empty raw global layers: only the winning folder's layer can decide.
        state: taskFolderState([]),
        cwd: path.join(innerReal, "sub"),
        ask: "command",
        text: "echo hi",
    });
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, innerUri);
});
it("checkAutoApproval command: judges a cwd inside a symlinked root by that root's layer when an outer root also contains it lexically", async () => {
    vi.clearAllMocks();
    const outerRoot = path.sep + "mock";
    const outerUri = makeUri(outerRoot);
    const linkPath = path.join(outerRoot, "link");
    const innerReal = path.join(outerRoot, "inner");
    const linkUri = makeUri(linkPath);
    // The outer root is registered first, and the registry holds the inner folder
    // as the link. The canonical cwd sits inside the link's target, and the outer
    // root is also a lexical prefix of the cwd. A lookup that trusted the first
    // lexical hit would enforce the outer folder's list and never read the folder
    // the command runs in.
    workspaceState.workspaceFolders = [{ uri: outerUri }, { uri: linkUri }];
    workspaceState.foldersByPath.set(outerRoot, outerUri);
    vi.mocked(fs.realpathSync).mockImplementation((target) => String(target) === linkPath ? innerReal : String(target));
    // The two folders hold opposite lists for "echo": the outer root allows what the inner
    // root denies, so the decision names the folder enforcement read.
    mockFolderConfigurations({
        [outerRoot]: { gate: true, allow: ["echo"] },
        [linkPath]: { gate: true, deny: ["echo"] },
    });
    const result = await checkAutoApproval({
        // Empty raw global layers: only the winning folder's layer can decide.
        state: taskFolderState([]),
        cwd: path.join(innerReal, "sub"),
        ask: "command",
        text: "echo hi",
    });
    // The deepest canonical match wins over the shallower lexical containment, so the
    // symlinked root's deny decides the command that runs inside it.
    expect(result).toEqual({ decision: "deny", autoDeny: { kind: "denylist", command: "echo hi", pattern: "echo" } });
    expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, linkUri);
});
it("realpathSync reports the on-disk case of a directory created with mixed case", () => {
    vi.clearAllMocks();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-scope-case-"));
    try {
        const dirName = "MixedCase-Dir";
        const dir = path.join(baseDir, dirName);
        fs.mkdirSync(dir);
        // The comparison trusts the case of the realpath output, so this pins it
        // against the real filesystem. The final component keeps the case it was
        // created with, and a differently-cased spelling does not sit inside it.
        const realBase = realPath(baseDir);
        expect(realPath(dir)).toBe(path.join(realBase, dirName));
        expect(path.join(realBase, dirName.toLowerCase()).startsWith(`${realPath(dir)}${path.sep}`)).toBe(false);
    }
    finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
it.skipIf(process.platform !== "win32")("checkAutoApproval command: routes a differently-cased root and cwd through the production resolvers", async () => {
    vi.clearAllMocks();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-scope-case-root-"));
    try {
        const rootName = "MixedCase-Root";
        const root = path.join(baseDir, rootName);
        const taskDir = path.join(root, "sub");
        fs.mkdirSync(root);
        fs.mkdirSync(taskDir);
        // Windows keeps one directory under any case, so the registry's spelling
        // and the cwd's spelling differ while naming the same directory. Both
        // resolvers must canonicalize before they compare.
        const registeredRoot = root.toUpperCase();
        const differentlyCasedCwd = taskDir.toUpperCase();
        const rootUri = makeUri(registeredRoot);
        workspaceState.workspaceFolders = [{ uri: rootUri }];
        workspaceState.foldersByPath.set(registeredRoot, rootUri);
        // The production resolver canonicalizes the registry entry with the native
        // resolver; the cwd arrives canonical from `fs/promises.realpath`. Both
        // report the on-disk spelling, which is what lets the two sides agree.
        vi.mocked(fs.realpathSync).mockImplementation((target) => realPathNative(String(target)));
        mockFolderConfigurations({ [registeredRoot]: { gate: true, allow: ["echo"] } });
        const canonicalCwd = await fs.promises.realpath(differentlyCasedCwd);
        expect(commandListFolderForResource(canonicalCwd)).toBe(rootUri);
        const result = await checkAutoApproval({
            state: taskFolderState([]),
            cwd: canonicalCwd,
            ask: "command",
            text: "echo hi",
        });
        // The folder list applies, so the cwd's case did not lose the layer.
        expect(result).toEqual({ decision: "approve" });
        expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(Package.name, rootUri);
    }
    finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
describe("classifyCommandListBaseline", () => {
    it("reports an entry a layer gained after display as externally added", () => {
        // The settings file gained "aws" while the dialog was open. The dialog never
        // showed it, so the submission omits it, and the save writes it back.
        const result = classifyCommandListBaseline({
            baseline: ["git"],
            incoming: ["git"],
            currentScopes: { global: [], workspace: ["aws"], merged: [] },
            gateAtDisplay: true,
        });
        expect(result.externallyAdded).toEqual(["aws"]);
    });
    const externalRows = [
        {
            name: "does not report a submitted entry that a workspace layer gained after display",
            baseline: ["git"],
            incoming: ["docker"],
            workspace: ["docker"],
            global: [],
            expected: [],
        },
        {
            name: "reports an entry that only the global layer gained after display",
            baseline: ["git"],
            incoming: ["git"],
            workspace: [],
            global: ["npm"],
            expected: ["npm"],
        },
        {
            name: "does not report a displayed entry the submission deleted",
            baseline: ["git"],
            incoming: [],
            workspace: ["git"],
            global: [],
            expected: [],
        },
    ];
    it.each(externalRows)("$name", (row) => {
        const result = classifyCommandListBaseline({
            baseline: row.baseline,
            incoming: row.incoming,
            currentScopes: { global: row.global, workspace: row.workspace, merged: [] },
            gateAtDisplay: true,
        });
        expect(result.externallyAdded).toEqual(row.expected);
    });
    it("reports a workspace entry the gate hid at display only when the global layer holds it", () => {
        // With the gate off no workspace entry was displayed, so the baseline omits
        // all of them. Reporting them would warn on every save, so only an entry the
        // displayed global layer also holds is a real file addition.
        const hiddenOnly = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: [], workspace: ["docker"], merged: [] },
            gateAtDisplay: false,
        });
        const alsoGlobal = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: ["docker"], workspace: ["docker"], merged: [] },
            gateAtDisplay: false,
        });
        expect(hiddenOnly.externallyAdded).toEqual([]);
        expect(alsoGlobal.externallyAdded).toEqual(["docker"]);
    });
    it("treats a sender with no baseline as unclassified and reports nothing as externally added", () => {
        const result = classifyCommandListBaseline({
            baseline: undefined,
            incoming: ["git"],
            currentScopes: { global: ["aws"], workspace: ["docker"], merged: [] },
            gateAtDisplay: undefined,
        });
        expect(result.externallyAdded).toEqual([]);
    });
    it("treats a baseline of the wrong runtime type as no baseline", () => {
        // A sender can put anything in the baseline slot. A non-array cannot answer
        // the display-time question, so the guard reports nothing.
        const result = classifyCommandListBaseline({
            // Deliberately wrong type: the runtime guard, not the type system, decides.
            baseline: "git",
            incoming: ["git"],
            currentScopes: { global: [], workspace: ["git"], merged: [] },
            gateAtDisplay: true,
        });
        expect(result.externallyAdded).toEqual([]);
    });
    it("does not report a workspace entry that a global entry covers", () => {
        // Both layers are one key's, here `allowedCommands`: a user-global "git" and a
        // workspace "git status". The gate is on and the global entry covers the
        // workspace entry, so the composition drops the workspace entry from display.
        // Its absence from the baseline is therefore display, not an addition, and the
        // save stays silent.
        const result = classifyCommandListBaseline({
            baseline: ["git"],
            incoming: ["git"],
            currentScopes: { global: ["git"], workspace: ["git status"], merged: [] },
            gateAtDisplay: true,
        });
        expect(result.externallyAdded).toEqual([]);
    });
    it("still reports a workspace entry that no global entry covers", () => {
        // The positive control: the same shape as the covered case, without the
        // covering global entry. The entry was added after display, so the warning
        // must still name it.
        const result = classifyCommandListBaseline({
            baseline: ["git"],
            incoming: ["git"],
            currentScopes: { global: [], workspace: ["git status"], merged: [] },
            gateAtDisplay: true,
        });
        expect(result.externallyAdded).toEqual(["git status"]);
    });
    it("does not report a workspace entry that the other key's global layer covers", () => {
        // This key is `deniedCommands` and holds no global entry. The `allowedCommands`
        // global layer holds "git", which the composition also applies to this key's
        // workspace layer, so the dialog never showed "git status". Its absence from
        // the baseline is display, not an addition.
        const result = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: [], workspace: ["git status"], merged: [] },
            gateAtDisplay: true,
            globalShadowAtSaveStart: ["git"],
        });
        expect(result.externallyAdded).toEqual([]);
    });
    it("still reports a workspace entry the other key's global layer does not cover", () => {
        // The positive control for the widened shadow array: the other key's global
        // layer holds an entry that covers nothing here, so this workspace entry was
        // never hidden and its absence from the baseline is an addition.
        const result = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: [], workspace: ["git status"], merged: [] },
            gateAtDisplay: true,
            globalShadowAtSaveStart: ["npm"],
        });
        expect(result.externallyAdded).toEqual(["git status"]);
    });
    it("still reports a global entry the other key's global layer happens to cover", () => {
        // The entry is in this key's own global layer, so the composition always
        // displayed it; its absence from the baseline is an addition even though the
        // other key's global layer covers it. Pins that the membership arm exists:
        // replacing it with `false` drops this report. It does not pin that the set
        // stays single-key, because this entry is reported under a widened set too.
        const result = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: ["git status"], workspace: [], merged: [] },
            gateAtDisplay: true,
            globalShadowAtSaveStart: ["git"],
        });
        expect(result.externallyAdded).toEqual(["git status"]);
    });
    it("does not report a workspace entry the other key's global layer holds verbatim", () => {
        // Membership is single-key: this key's global layer is empty, so the entry is
        // absent from the membership set and the shadow test alone decides it. The
        // other key's global layer holds "git status" itself, so the composition
        // dropped the workspace copy from display and its absence from the baseline
        // is display. A membership set that also held the other key's globals would
        // match this entry exactly, short-circuit the shadow test, and report an entry
        // the dialog never showed.
        const result = classifyCommandListBaseline({
            baseline: [],
            incoming: [],
            currentScopes: { global: [], workspace: ["git status"], merged: [] },
            gateAtDisplay: true,
            globalShadowAtSaveStart: ["git status"],
        });
        expect(result.externallyAdded).toEqual([]);
    });
});
describe("selectLiveGlobalCommandList", () => {
    const liveRows = [
        {
            name: "returns the user-level value when settings.json holds one, whatever the copy holds",
            key: "allowedCommands",
            copy: ["git", "npm"],
            inspected: { globalValue: ["git"], defaultValue: ["npm"] },
            expected: ["git"],
        },
        {
            name: "returns the activation-seeded copy of an absent allow key while it equals the default",
            key: "allowedCommands",
            copy: ["git"],
            inspected: { globalValue: undefined, defaultValue: ["git"] },
            expected: ["git"],
        },
        {
            name: "returns no entries for an absent allow key whose copy differs from the default",
            key: "allowedCommands",
            copy: ["git", "npm"],
            inspected: { globalValue: undefined, defaultValue: ["git"] },
            expected: [],
        },
        {
            name: "returns the copy of an absent deny key, so a deny entry still denies",
            key: "deniedCommands",
            copy: ["rm"],
            inspected: { globalValue: undefined, defaultValue: [] },
            expected: ["rm"],
        },
        {
            name: "returns the copy when the configuration could not be read",
            key: "allowedCommands",
            copy: ["git"],
            inspected: undefined,
            expected: ["git"],
        },
        {
            name: "returns the copy for a user-level value stored as null",
            key: "allowedCommands",
            copy: ["git"],
            inspected: { globalValue: null, defaultValue: [] },
            expected: ["git"],
        },
    ];
    it.each(liveRows)("$name", (row) => {
        expect(selectLiveGlobalCommandList(row.key, row.copy, row.inspected)).toEqual(row.expected);
    });
});
describe("displayedCommandListScopes", () => {
    const base = {
        baseline: [],
        incoming: [],
        globalNow: [],
        workspaceNow: [],
        gateAtDisplay: true,
    };
    it("deletes a displayed entry the submission omits from every layer that held it", () => {
        // Both layers showed "echo", so its omission is a deletion of both copies. The
        // merged baseline cannot say that on its own, which is why the workspace share
        // is passed beside it.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["echo", "git"],
            incoming: ["git"],
            globalNow: ["echo", "git"],
            workspaceNow: ["echo"],
            workspaceDisplayed: ["echo"],
        });
        expect(result.displayedGlobal).toEqual(["echo", "git"]);
        expect(result.displayedWorkspace).toEqual(["echo"]);
        expect(result.writableGlobal).toEqual(["git"]);
        expect(result.writableWorkspace).toEqual([]);
    });
    it("keeps an entry the dialog never displayed, so a file edit made while it was open survives", () => {
        // "aws" reached the workspace layer after the dialog rendered its list, so the
        // workspace share omits it and the save has no evidence that the user removed it.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["git"],
            incoming: ["git"],
            workspaceNow: ["git", "aws"],
            workspaceDisplayed: ["git"],
        });
        expect(result.displayedWorkspace).toEqual(["git"]);
        expect(result.writableWorkspace).toEqual(["git", "aws"]);
    });
    it("carries a global entry the baseline omits, so a file edit made while the dialog was open survives", () => {
        // "npm" reached the global layer after the dialog rendered its list, so the
        // baseline omits it. The global write replaces its layer, so the entry is lost
        // unless the carry-over clause writes it back.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["git"],
            incoming: ["git"],
            globalNow: ["git", "npm"],
        });
        expect(result.displayedGlobal).toEqual(["git"]);
        expect(result.writableGlobal).toEqual(["git", "npm"]);
    });
    it("keeps a displayed global entry the submission carries", () => {
        // The shape of an absent deny key: the live read returns the state copy, so
        // the dialog showed "rm" and the global layer holds it. Kept on screen means
        // kept in the write.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["rm"],
            incoming: ["rm"],
            globalNow: ["rm"],
            globalDisplayed: ["rm"],
        });
        expect(result.writableGlobal).toEqual(["rm"]);
    });
    it("deletes nothing when the gate hid the workspace layer at display", () => {
        // The dialog showed only the global layer, so no workspace entry was displayed
        // and none may be deleted by omission. A new entry lands in the global write.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["git"],
            incoming: ["git", "docker"],
            globalNow: ["git"],
            workspaceNow: ["echo"],
            gateAtDisplay: false,
        });
        expect(result.displayedWorkspace).toEqual([]);
        expect(result.writableWorkspace).toEqual(["echo"]);
        expect(result.displayedGlobal).toEqual(["git"]);
    });
    it("applies the omission rule to every layer entry when the sender omits the baseline", () => {
        // The compatibility branch: with no displayed list the save treats each layer
        // as fully displayed, so an omission is a deletion, exactly as every save
        // behaved before the baseline existed.
        const result = displayedCommandListScopes({
            ...base,
            baseline: undefined,
            incoming: ["git"],
            globalNow: ["git", "aws"],
            workspaceNow: ["echo", "docker"],
        });
        expect(result.displayedGlobal).toEqual(["git", "aws"]);
        expect(result.displayedWorkspace).toEqual(["echo", "docker"]);
        expect(result.writableGlobal).toEqual(["git"]);
        expect(result.writableWorkspace).toEqual([]);
    });
    it("carries a workspace entry the workspace layer did not show, so a displayed global entry does not delete it", () => {
        // "echo" is a user-global entry the dialog showed, and it reached the workspace
        // layer only after display. The merged baseline names "echo" once, so reading it
        // as the workspace layer's displayed set would delete the workspace copy on a
        // submission that omits it. The per-layer share proves the workspace layer never
        // showed it, so the entry is carried.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["echo"],
            incoming: [],
            globalNow: ["echo"],
            workspaceNow: ["echo"],
            workspaceDisplayed: [],
        });
        expect(result.displayedWorkspace).toEqual([]);
        expect(result.writableWorkspace).toEqual(["echo"]);
    });
    it("carries every workspace entry when the sender omits the per-layer field", () => {
        // A sender that names the baseline but not the workspace share cannot say which
        // layer showed an entry. Carrying is the safe direction: an unshown entry
        // survives, and nothing is deleted on evidence the sender never supplied.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["echo"],
            incoming: [],
            globalNow: ["echo"],
            workspaceNow: ["echo"],
        });
        expect(result.displayedWorkspace).toEqual([]);
        expect(result.writableWorkspace).toEqual(["echo"]);
    });
    it("keeps a workspace entry out of the global write", () => {
        // A workspace-only entry that the submission carries stays in its own layer, so
        // a save cannot flatten it into global settings.
        const result = displayedCommandListScopes({
            ...base,
            baseline: ["git", "docker"],
            incoming: ["git", "docker"],
            globalNow: ["git"],
            workspaceNow: ["docker"],
        });
        expect(result.writableGlobal).toEqual(["git"]);
        expect(result.writableWorkspace).toEqual(["docker"]);
    });
});
/**
 * The global half of one settings save, composed as the save handler composes it:
 * the live read from the save-start snapshot, the deletion rule, and the split.
 * The workspace layer is empty, so the global write alone carries the outcome.
 */
function composeGlobalSave(state) {
    const live = selectLiveGlobalCommandList(state.key, state.copy, {
        globalValue: state.config,
        defaultValue: state.shippedDefault,
    });
    const scopes = displayedCommandListScopes({
        baseline: state.displayed,
        incoming: state.submitted,
        globalNow: live,
        workspaceNow: [],
        gateAtDisplay: true,
        workspaceDisplayed: [],
        globalDisplayed: state.displayed,
    });
    return splitCommandListScopes(state.submitted, scopes.writableWorkspace, scopes.writableGlobal, live, [
        ...scopes.displayedGlobal,
        ...scopes.displayedWorkspace,
    ]).globalWrite;
}
describe("settings save of the global command-list layer", () => {
    it("keeps a displayed and submitted deny entry whose key settings.json no longer holds", () => {
        // The user deleted `deniedCommands` from settings.json. Enforcement and the
        // dialog still deny "rm" from the state copy, and the user saves without
        // touching it. The save must not drop a deny entry the dialog still shows.
        const write = composeGlobalSave({
            key: "deniedCommands",
            config: undefined,
            copy: ["rm"],
            shippedDefault: [],
            displayed: ["rm"],
            submitted: ["rm"],
        });
        expect(write).toEqual(["rm"]);
    });
    it("adds an entry the user removed from settings.json and then typed again in the dialog", () => {
        // "npm" left settings.json while the state copy kept it. The dialog showed the
        // live layer, so the user did not see "npm" and typed it again. That is a new
        // entry, and the save must write it rather than drop it while reporting success.
        const write = composeGlobalSave({
            key: "allowedCommands",
            config: ["git"],
            copy: ["git", "npm"],
            shippedDefault: [],
            displayed: ["git"],
            submitted: ["git", "npm"],
        });
        expect(write).toEqual(["git", "npm"]);
    });
    it("does not write back an entry only the state copy still holds", () => {
        // The same removal without the retype: "npm" is gone from settings.json, so a
        // save that writes it back would re-widen auto-approval behind the user's back.
        const write = composeGlobalSave({
            key: "allowedCommands",
            config: ["git"],
            copy: ["git", "npm"],
            shippedDefault: [],
            displayed: ["git"],
            submitted: ["git"],
        });
        expect(write).toEqual(["git"]);
    });
    it("keeps the activation-seeded default on a first save and deletes what the user removed", () => {
        const write = composeGlobalSave({
            key: "allowedCommands",
            config: undefined,
            copy: ["git", "npm"],
            shippedDefault: ["git", "npm"],
            displayed: ["git", "npm"],
            submitted: ["git"],
        });
        expect(write).toEqual(["git"]);
    });
    // Every combination of the stores and the dialog over two entries. The oracle is
    // stated in the user's terms: the live list is what display and enforcement
    // read, a displayed entry survives only when submitted, an undisplayed live
    // entry is carried, and an entry the live list lacks is written only when the
    // user typed it as new. The state copy and the shipped default reach the result
    // only through the live list, so no combination can resurrect a removed entry.
    const universe = ["git", "npm"];
    const subsets = [[], ["git"], ["npm"], ["git", "npm"]];
    const configs = [undefined, ...subsets];
    function expectedLive(key, config, copy, shippedDefault) {
        if (config !== undefined) {
            return config;
        }
        if (key === "deniedCommands") {
            return copy;
        }
        const copyIsDefault = copy.length === shippedDefault.length && copy.every((e) => shippedDefault.includes(e));
        return copyIsDefault ? copy : [];
    }
    it.each(["allowedCommands", "deniedCommands"])("matches the oracle in every store and dialog state for %s", (key) => {
        const failures = [];
        for (const config of configs) {
            for (const copy of subsets) {
                for (const shippedDefault of subsets) {
                    for (const displayed of subsets) {
                        for (const submitted of subsets) {
                            const live = expectedLive(key, config, copy, shippedDefault);
                            const expected = universe.filter((entry) => live.includes(entry)
                                ? !displayed.includes(entry) || submitted.includes(entry)
                                : submitted.includes(entry) && !displayed.includes(entry));
                            const actual = [
                                ...composeGlobalSave({ key, config, copy, shippedDefault, displayed, submitted }),
                            ].sort();
                            if (actual.join(",") !== expected.join(",")) {
                                failures.push(JSON.stringify({
                                    config,
                                    copy,
                                    shippedDefault,
                                    displayed,
                                    submitted,
                                    actual,
                                    expected,
                                }));
                            }
                        }
                    }
                }
            }
        }
        expect(failures).toEqual([]);
    });
});
describe("rollbackFailedCommandListWrite", () => {
    it("reports that nothing needs undoing when the global write never landed", async () => {
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: [],
            globalLayerAtSaveStart: undefined,
            globalWriteApplied: false,
            readGlobalLayer: () => {
                throw new Error("must not be read");
            },
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "not-applied" });
        expect(writeGlobalLayer).not.toHaveBeenCalled();
    });
    it("removes this save's own additions and restores what it removed", async () => {
        // The save replaced ["git"] with ["git", "aws"]. The undo must drop "aws"
        // and keep "git", and it must not re-add anything the save never removed.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git", "aws"],
            configGlobalAtSaveStart: ["git"],
            globalLayerAtSaveStart: ["git"],
            globalWriteApplied: true,
            readGlobalLayer: () => ["git", "aws"],
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledTimes(1);
        expect(writeGlobalLayer).toHaveBeenCalledWith(["git"]);
    });
    it("clears the key when a third party deleted the layer mid-save", async () => {
        // The layer held "git" at save start and this save removed it, so the delta
        // wants to write "git" back. The re-read finds no layer at all: a later
        // writer deleted the key, which is the same decision as writing `[]` but
        // stated more strongly. Restoring the removed entry would resurrect a layer
        // the user deleted, so the rollback clears the key.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: [],
            configGlobalAtSaveStart: ["git"],
            globalLayerAtSaveStart: ["git"],
            globalWriteApplied: true,
            readGlobalLayer: () => undefined,
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledTimes(1);
        expect(writeGlobalLayer).toHaveBeenCalledWith(undefined);
        expect(writeGlobalLayer).not.toHaveBeenCalledWith(["git"]);
    });
    it("restores an entry this save removed", async () => {
        // The save replaced ["git", "aws"] with ["git"], so the undo must put "aws"
        // back. A delta that only drops its own additions would leave the deletion.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: ["git", "aws"],
            globalLayerAtSaveStart: ["git", "aws"],
            globalWriteApplied: true,
            readGlobalLayer: () => ["git"],
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledWith(["git", "aws"]);
    });
    it("keeps an entry a third party added mid-save", async () => {
        // The re-read holds "npm", which this save never wrote. A snapshot rewind
        // would delete it, so the delta must leave it in place.
        const writeGlobalLayer = vi.fn(async () => undefined);
        await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git", "aws"],
            configGlobalAtSaveStart: ["git"],
            globalLayerAtSaveStart: ["git"],
            globalWriteApplied: true,
            readGlobalLayer: () => ["git", "aws", "npm"],
            writeGlobalLayer,
        });
        expect(writeGlobalLayer).toHaveBeenCalledWith(["git", "npm"]);
    });
    it("clears the key when the re-read finds no layer and the undo is empty", async () => {
        // The layer held "git" at save start and the save wrote the same list, so
        // the delta is empty. A re-read that finds no layer means a third party
        // cleared it mid-save. Writing `[]` would materialize a layer no user made.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: ["git"],
            globalLayerAtSaveStart: ["git"],
            globalWriteApplied: true,
            readGlobalLayer: () => undefined,
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledWith(undefined);
    });
    it("does not duplicate an entry the undo both keeps and restores", async () => {
        // The save removed "aws" and the re-read still holds it, so the undo meets
        // "aws" twice: once in the kept fresh list and once in the removed set.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: ["git", "aws"],
            globalLayerAtSaveStart: ["git", "aws"],
            globalWriteApplied: true,
            readGlobalLayer: () => ["git", "aws"],
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledWith(["git", "aws"]);
    });
    it("clears the key instead of materializing an empty layer", async () => {
        // The layer was absent at save start and the save wrote only its own entries.
        // The undo restores absence, so the activation seed still sees a user override.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: [],
            globalLayerAtSaveStart: undefined,
            globalWriteApplied: true,
            readGlobalLayer: () => ["git"],
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledWith(undefined);
    });
    it("keeps another writer's empty layer rather than clearing it", async () => {
        // The layer started absent, and another writer cleared it to `[]` mid-save.
        // That clear is a decision this save must not undo.
        const writeGlobalLayer = vi.fn(async () => undefined);
        await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: [],
            globalLayerAtSaveStart: undefined,
            globalWriteApplied: true,
            readGlobalLayer: () => [],
            writeGlobalLayer,
        });
        expect(writeGlobalLayer).toHaveBeenCalledWith([]);
    });
    it("leaves another writer's clear in place instead of restoring the entries this save removed", async () => {
        // The layer held "git", this save replaced it with "new", and the workspace
        // write then failed. A later writer cleared the layer to `[]`. Restoring
        // "git" would re-add an entry the user just deleted, so the undo keeps the
        // clear. The restore still runs, because the failed write leaves the layer
        // half-applied otherwise.
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["new"],
            configGlobalAtSaveStart: ["git"],
            globalLayerAtSaveStart: ["git"],
            globalWriteApplied: true,
            readGlobalLayer: () => [],
            writeGlobalLayer,
        });
        expect(result).toEqual({ status: "rolled-back" });
        expect(writeGlobalLayer).toHaveBeenCalledTimes(1);
        expect(writeGlobalLayer).toHaveBeenCalledWith([]);
        expect(writeGlobalLayer).not.toHaveBeenCalledWith(["git"]);
    });
    it("reports a failed re-read and writes nothing", async () => {
        const writeGlobalLayer = vi.fn(async () => undefined);
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: [],
            globalLayerAtSaveStart: undefined,
            globalWriteApplied: true,
            readGlobalLayer: () => {
                throw new Error("configuration unavailable");
            },
            writeGlobalLayer,
        });
        expect(result.status).toBe("re-read-failed");
        expect(result).toMatchObject({ message: expect.stringContaining("could not be re-read to undo this save") });
        expect(writeGlobalLayer).not.toHaveBeenCalled();
    });
    it("reports a failed restore and does not claim the undo landed", async () => {
        const result = await rollbackFailedCommandListWrite({
            key: "allowedCommands",
            failure: "workspace write failed",
            globalWrite: ["git"],
            configGlobalAtSaveStart: [],
            globalLayerAtSaveStart: undefined,
            globalWriteApplied: true,
            readGlobalLayer: () => ["git"],
            writeGlobalLayer: async () => {
                throw new Error("restore rejected");
            },
        });
        expect(result.status).toBe("restore-failed");
        expect(result).toMatchObject({ message: expect.stringContaining("global-scoped restore also failed") });
        expect(result).not.toEqual({ status: "rolled-back" });
    });
});
//# sourceMappingURL=commandScope.spec.js.map