import * as fs from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { safeWriteJson } from "../safeWriteJson";
import { deleteJsonFile, recoverMissingJsonFile } from "../jsonFileRecovery";
vi.mock("fs/promises", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, rename: vi.fn(actual.rename), realpath: vi.fn(actual.realpath) };
});
function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
// Invariant: JsonFileLockIdentity.SameFileSerialized. All aliases share the writer's lock.
describe("JSON file lock identity", () => {
    const linkKinds = ["directory", "file"].filter((link) => link !== "file" || process.platform !== "win32");
    afterEach(() => vi.restoreAllMocks());
    it.skipIf(process.platform === "win32")("resolves a relative dangling file link from its real parent", async () => {
        const directory = await fs.mkdtemp(join(tmpdir(), "json-relative-link-"));
        try {
            await fs.mkdir(join(directory, "real", "nested"), { recursive: true });
            await fs.symlink(join(directory, "real", "nested"), join(directory, "alias"), "junction");
            await fs.symlink("../target.json", join(directory, "real", "nested", "link.json"));
            await safeWriteJson(join(directory, "alias", "link.json"), { saved: true });
            expect(JSON.parse(await fs.readFile(join(directory, "real", "target.json"), "utf8"))).toEqual({
                saved: true,
            });
            await expect(fs.stat(join(directory, "target.json"))).rejects.toMatchObject({ code: "ENOENT" });
        }
        finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
    it.each(linkKinds)("restores a missing target through a %s symlink", async (link) => {
        const directory = await fs.mkdtemp(join(tmpdir(), "json-lock-recovery-"));
        try {
            const realDirectory = join(directory, "real");
            await fs.mkdir(realDirectory);
            const target = join(realDirectory, "target.json");
            const alias = link === "directory" ? join(directory, "alias", "target.json") : join(realDirectory, "alias.json");
            if (link === "directory")
                await fs.symlink(realDirectory, join(directory, "alias"), "junction");
            else
                await fs.symlink("target.json", alias);
            await fs.writeFile(join(realDirectory, ".target.json.bak_1_saved.tmp"), '{"committed":true}');
            await expect(recoverMissingJsonFile(alias)).resolves.toBe(true);
            expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ committed: true });
            if (link === "file")
                expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
        }
        finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
    it.each(["write", "delete", "recover"].flatMap((operation) => ["EACCES", "EIO"].map((code) => ({ operation, code }))))("does not hide a path resolution error during $operation: $code", async ({ operation, code }) => {
        const error = Object.assign(new Error("resolution failed"), { code });
        vi.mocked(fs.realpath).mockRejectedValueOnce(error);
        const pending = operation === "write"
            ? safeWriteJson("unreadable.json", {})
            : operation === "delete"
                ? deleteJsonFile("unreadable.json")
                : recoverMissingJsonFile("unreadable.json");
        await expect(pending).rejects.toBe(error);
    });
    it.each(linkKinds.flatMap((link) => [true, false].flatMap((exists) => ["delete", "recover"].map((operation) => ({ link, exists, operation })))))("serializes $operation through a $link symlink, target exists $exists", async ({ link, exists, operation }) => {
        const directory = await fs.mkdtemp(join(tmpdir(), "json-lock-identity-"));
        const realDirectory = join(directory, "real");
        await fs.mkdir(realDirectory);
        const target = join(realDirectory, "target.json");
        const alias = link === "directory" ? join(directory, "alias", "target.json") : join(realDirectory, "alias.json");
        const entered = deferred();
        const resume = deferred();
        let writing;
        let deleting;
        try {
            if (exists)
                await fs.writeFile(target, '{"before":true}');
            if (link === "directory")
                await fs.symlink(realDirectory, join(directory, "alias"), "junction");
            else
                await fs.symlink("target.json", alias);
            const actual = await vi.importActual("fs/promises");
            vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
                entered.resolve();
                await resume.promise;
                await actual.rename(from, to);
            });
            writing = safeWriteJson(alias, { saved: true });
            await entered.promise;
            if (operation === "recover") {
                await expect(recoverMissingJsonFile(alias, { waitForStaleLock: false })).rejects.toMatchObject({
                    code: "ELOCKED",
                });
                resume.resolve();
                await writing;
                expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ saved: true });
            }
            else {
                let completed = false;
                deleting = deleteJsonFile(alias).then(() => {
                    completed = true;
                });
                await new Promise((resolve) => setTimeout(resolve, 50));
                const deletedBeforeWrite = completed;
                resume.resolve();
                await Promise.all([writing, deleting]);
                expect(deletedBeforeWrite).toBe(false);
                await expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
            }
            if (link === "file")
                expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
        }
        finally {
            resume.resolve();
            await Promise.allSettled([writing, deleting]);
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
});
//# sourceMappingURL=jsonFileLockIdentity.test.js.map