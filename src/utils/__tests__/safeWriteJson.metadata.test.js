import * as fs from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { safeWriteJson, SKIP_JSON_WRITE } from "../safeWriteJson";
vi.mock("fs/promises", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, open: vi.fn(actual.open), chmod: vi.fn(actual.chmod) };
});
afterEach(() => vi.restoreAllMocks());
// Invariants: JsonWriteMetadata.KeepMode, KeepLink, and SkipUnchanged.
it
    .skipIf(process.platform === "win32")
    .each([0o400, 0o600, 0o640, 0o644].flatMap((mode) => [false, true].map((linked) => ({ mode, linked }))))("keeps mode $mode with symlink $linked", async ({ mode, linked }) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "json-metadata-"));
    try {
        const target = join(directory, "target.json");
        const link = join(directory, "settings.json");
        await fs.writeFile(target, '{"old":true}');
        await fs.chmod(target, mode);
        if (linked)
            await fs.symlink("target.json", link);
        await safeWriteJson(linked ? link : target, { saved: true });
        if (linked)
            expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
        expect((await fs.stat(target)).mode & 0o777).toBe(mode);
        expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ saved: true });
    }
    finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});
it("skips an unchanged merge without replacing the file", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "json-noop-"));
    try {
        const target = join(directory, "settings.json");
        await fs.writeFile(target, '{ "mcpServers": {} }');
        const before = await fs.stat(target);
        await safeWriteJson(target, {}, { merge: () => SKIP_JSON_WRITE });
        expect((await fs.stat(target)).ino).toBe(before.ino);
        expect(await fs.readFile(target, "utf8")).toBe('{ "mcpServers": {} }');
    }
    finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});
// Invariant: a project write cannot follow a link outside the real workspace.
it.skipIf(process.platform === "win32").each([true, false])("checks the workspace boundary for an existing target %s", async (exists) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "json-workspace-"));
    try {
        const workspace = join(directory, "workspace");
        await fs.mkdir(workspace);
        const outside = exists ? join(directory, "outside.json") : join(directory, "missing", "outside.json");
        if (exists)
            await fs.writeFile(outside, '{"keep":true}');
        const linked = join(workspace, "mcp.json");
        await fs.symlink(outside, linked);
        await expect(safeWriteJson(linked, {}, { allowedRoot: workspace })).rejects.toThrow("outside the allowed root");
        if (exists)
            expect(await fs.readFile(outside, "utf8")).toBe('{"keep":true}');
        else
            await expect(fs.stat(join(directory, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
        const inside = join(workspace, "inside.json");
        await fs.unlink(linked);
        await fs.symlink(inside, linked);
        await safeWriteJson(linked, { saved: true }, { allowedRoot: workspace });
        expect(JSON.parse(await fs.readFile(inside, "utf8"))).toEqual({ saved: true });
    }
    finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});
it("flushes a private temporary file before restoring a read-only mode", async () => {
    const actual = await vi.importActual("fs/promises");
    const directory = await fs.mkdtemp(join(tmpdir(), "json-flush-mode-"));
    try {
        const target = join(directory, "settings.json");
        await fs.writeFile(target, "{}");
        await actual.chmod(target, 0o400);
        const events = [];
        vi.mocked(fs.open).mockImplementation(async (file, flags, mode) => {
            const handle = await actual.open(file, flags, mode);
            const sync = handle.sync.bind(handle);
            vi.spyOn(handle, "sync").mockImplementation(async () => {
                events.push("sync");
                await sync();
            });
            return handle;
        });
        vi.mocked(fs.chmod).mockImplementation(async (file, mode) => {
            if (process.platform !== "win32")
                expect((await actual.stat(file)).mode & 0o777).toBe(0o600);
            events.push("chmod");
            await actual.chmod(file, mode);
        });
        await safeWriteJson(target, { saved: true });
        expect(events).toEqual(["sync", "chmod"]);
    }
    finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
});
//# sourceMappingURL=safeWriteJson.metadata.test.js.map