import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import { EventEmitter } from "events";
import { clearAllMocks } from "../../../../test-utils/reset";
// Mock crypto — verifyChecksum reads the archive file (mocked via createReadStream)
// and computes a SHA-256. We make digest() dynamically return the expected checksum
// for the current process.platform/arch so verification always passes in unit tests.
const CHECKSUMS = {
    "linux-x64": "33a6c8ae78d750e917b291524d788747c62de795274def5c6b07b7a6d1671493",
    "linux-arm64": "a4a3fbca363f5a894a57594679c787ff6b4ac1332ebf0edcb36cc89f348c7aba",
    "darwin-arm64": "f8b5718e2264c9addbf61ac52f0106f1ebb6717980bf25ecfe135d12f164ed30",
    "win32-x64": "2a8734d486db1feaa3bd3cf111d1ac17c805102d758be8f5295fbc862ee00bb3",
};
vi.mock("crypto", () => ({
    createHash: vi.fn(() => ({
        update: vi.fn().mockReturnThis(),
        digest: vi.fn(() => CHECKSUMS[`${process.platform}-${process.arch}`] ?? "no-match"),
    })),
}));
// Mock fs/promises
vi.mock("fs/promises", () => ({
    mkdir: vi.fn().mockResolvedValue(undefined),
    access: vi.fn(),
    chmod: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn(),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue([]),
}));
vi.mock("proper-lockfile", () => ({
    lock: vi.fn().mockResolvedValue(vi.fn().mockResolvedValue(undefined)),
}));
// Mock fs (createWriteStream and createReadStream for checksum verification)
let closeHandler;
const mockWriteStream = {
    on: vi.fn(),
    close: vi.fn(),
};
const onWriteStreamEvent = (event, callback) => {
    if (event === "finish")
        setImmediate(callback);
    if (event === "close")
        closeHandler = callback;
};
vi.mock("fs", () => ({
    createWriteStream: vi.fn(() => mockWriteStream),
    createReadStream: vi.fn(() => {
        const { EventEmitter } = require("events");
        const stream = new EventEmitter();
        setImmediate(() => {
            stream.emit("data", Buffer.from("fake-archive-content"));
            stream.emit("end");
        });
        return stream;
    }),
}));
// Mock https — fresh emitters per invocation to avoid listener leaks across tests
let mockRequest;
let mockResponse;
vi.mock("https", () => ({
    get: vi.fn((_url, callback) => {
        mockRequest = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
        mockResponse = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: {},
            pipe: vi.fn(),
            destroy: vi.fn(),
        });
        setImmediate(() => callback(mockResponse));
        return mockRequest;
    }),
}));
// Mock child_process spawn for tar/unzip extraction
const mockExtractProcess = new EventEmitter();
mockExtractProcess.stderr = new EventEmitter();
vi.mock("child_process", () => ({
    spawn: vi.fn(() => {
        // Simulate successful extraction
        setImmediate(() => mockExtractProcess.emit("close", 0));
        return mockExtractProcess;
    }),
}));
import { isSembleSupportedPlatform, getSembleSupportedPlatforms, downloadSemble, getSembleBinaryPath, SEMBLE_SHA256, SEMBLE_MAX_ARCHIVE_BYTES, } from "../semble-downloader";
import * as https from "https";
import { spawn } from "child_process";
// Guards against drift: the local CHECKSUMS table that drives the crypto mock
// must stay in lock-step with the production SEMBLE_SHA256 constant. A future
// version bump that updates SEMBLE_SHA256 but misses this copy would otherwise
// silently mock the wrong hash and let checksum verification pass spuriously.
describe("SEMBLE_SHA256 checksum fixture", () => {
    it("the local CHECKSUMS table matches the exported SEMBLE_SHA256 constant", () => {
        expect(CHECKSUMS).toEqual(SEMBLE_SHA256);
    });
});
describe("Semble archive download limit", () => {
    it("allows 100 MiB for future release growth", () => {
        expect(SEMBLE_MAX_ARCHIVE_BYTES).toBe(100 * 1024 * 1024);
    });
});
describe("semble-downloader", () => {
    beforeEach(() => {
        clearAllMocks();
        closeHandler = undefined;
        mockWriteStream.on = vi.fn(onWriteStreamEvent);
        mockWriteStream.close = vi.fn(() => closeHandler?.());
        https.get.mockImplementation((_url, callback) => {
            mockRequest = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
            mockResponse = Object.assign(new EventEmitter(), {
                statusCode: 200,
                headers: {},
                pipe: vi.fn(),
                destroy: vi.fn(),
            });
            setImmediate(() => callback(mockResponse));
            return mockRequest;
        });
    });
    describe("isSembleSupportedPlatform", () => {
        it("should return true for linux-x64", () => {
            expect(isSembleSupportedPlatform("linux", "x64")).toBe(true);
        });
        it("should return true for linux-arm64", () => {
            expect(isSembleSupportedPlatform("linux", "arm64")).toBe(true);
        });
        it("should return true for darwin-arm64", () => {
            expect(isSembleSupportedPlatform("darwin", "arm64")).toBe(true);
        });
        it("should return true for win32-x64", () => {
            expect(isSembleSupportedPlatform("win32", "x64")).toBe(true);
        });
        it("should return false for darwin-x64 (Intel Mac not supported)", () => {
            expect(isSembleSupportedPlatform("darwin", "x64")).toBe(false);
        });
        it("should return false for win32-arm64", () => {
            expect(isSembleSupportedPlatform("win32", "arm64")).toBe(false);
        });
        it("should return false for freebsd-x64", () => {
            expect(isSembleSupportedPlatform("freebsd", "x64")).toBe(false);
        });
        it("should use process.platform and process.arch when no args provided", () => {
            const result = isSembleSupportedPlatform();
            expect(typeof result).toBe("boolean");
        });
    });
    describe("getSembleSupportedPlatforms", () => {
        it("should return all supported platform-arch combinations", () => {
            const platforms = getSembleSupportedPlatforms();
            expect(platforms).toContain("linux-x64");
            expect(platforms).toContain("linux-arm64");
            expect(platforms).toContain("darwin-arm64");
            expect(platforms).toContain("win32-x64");
            expect(platforms).toHaveLength(4);
        });
    });
    describe("downloadSemble", () => {
        it("should return undefined on unsupported platform", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            try {
                const result = await downloadSemble("/some/dir");
                expect(result).toBeUndefined();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should return existing binary path if already extracted", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
            Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockResolvedValue("v0.4.1");
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                expect(fs.mkdir).toHaveBeenCalledWith("/storage", { recursive: true });
                expect(fs.chmod).toHaveBeenCalledWith(path.join("/storage", "semble", "semble"), 0o755);
                // Should NOT attempt to download
                expect(https.get).not.toHaveBeenCalled();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should download and extract archive when not present", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                // The release URL must target the current SEMBLE_VERSION tag — a typo
                // in SEMBLE_VERSION would otherwise fetch the wrong release while still
                // matching the unversioned asset filename.
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("v0.4.1"), expect.any(Function));
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("semble-linux-x64-fast.tar.gz"), expect.any(Function));
                // Should call tar for extraction into staging directory
                expect(spawn).toHaveBeenCalledWith("tar", [
                    "-xzf",
                    path.join("/storage", "v0.4.1-semble-linux-x64-fast.tar.gz"),
                    "-C",
                    path.join("/storage", "semble.new"),
                    "--no-same-owner",
                    "--no-overwrite-dir",
                ], expect.any(Object));
                expect(fs.chmod).toHaveBeenCalledWith(path.join("/storage", "semble.new", "semble"), 0o755);
                // Should rename staging to final
                expect(fs.rename).toHaveBeenCalledWith(path.join("/storage", "semble.new"), path.join("/storage", "semble"));
                // Version file should be written
                expect(fs.writeFile).toHaveBeenCalledWith(path.join("/storage", "semble.new", ".semble-version"), "v0.4.1", "utf-8");
                // Archive should be cleaned up (version-prefixed local cache path)
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "v0.4.1-semble-linux-x64-fast.tar.gz"), {
                    force: true,
                });
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should not chmod on windows", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "win32", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockResolvedValue("v0.4.1");
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble.exe"));
                expect(fs.chmod).not.toHaveBeenCalled();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should throw and clean up on download failure", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
            fs.access.mockRejectedValue(new Error("ENOENT"));
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            https.get.mockImplementation((_url, callback) => {
                const res = Object.assign(new EventEmitter(), {
                    statusCode: 404,
                    headers: {},
                    pipe: vi.fn(),
                    destroy: vi.fn(),
                });
                setImmediate(() => callback(res));
                const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
                return req;
            });
            try {
                await expect(downloadSemble("/storage")).rejects.toThrow("Failed to download semble");
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "v0.4.1-semble-linux-arm64-fast.tar.gz"), {
                    force: true,
                });
                // Should clean up staging directory, not the original
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "semble.new"), {
                    recursive: true,
                    force: true,
                });
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should follow redirects", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
            Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            // First call returns a redirect, second call returns 200
            let callCount = 0;
            https.get.mockImplementation((_url, callback) => {
                callCount++;
                const res = new EventEmitter();
                if (callCount === 1) {
                    res.statusCode = 302;
                    res.headers = {
                        location: "https://objects.githubusercontent.com/semble-macos-arm64-fast.tar.gz",
                    };
                    res.destroy = vi.fn();
                }
                else {
                    res.statusCode = 200;
                    res.headers = {};
                    res.pipe = vi.fn();
                    res.destroy = vi.fn();
                }
                setImmediate(() => callback(res));
                const req = new EventEmitter();
                req.setTimeout = vi.fn();
                return req;
            });
            // Simulate successful download on the second response
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                expect(https.get).toHaveBeenCalledTimes(2);
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should block redirects to untrusted domains", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
            Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
            fs.access.mockRejectedValue(new Error("ENOENT"));
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            https.get.mockImplementation((_url, callback) => {
                const res = new EventEmitter();
                res.statusCode = 302;
                res.headers = { location: "https://evil.example.com/malicious-binary.tar.gz" };
                res.destroy = vi.fn();
                setImmediate(() => callback(res));
                const req = new EventEmitter();
                req.setTimeout = vi.fn();
                return req;
            });
            try {
                await expect(downloadSemble("/storage")).rejects.toThrow("untrusted domain");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should block redirects to domains that suffix-match trusted domains (e.g. evilgithub.com)", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
            Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
            fs.access.mockRejectedValue(new Error("ENOENT"));
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            https.get.mockImplementation((_url, callback) => {
                const res = new EventEmitter();
                res.statusCode = 302;
                res.headers = { location: "https://evilgithub.com/malicious-binary.tar.gz" };
                res.destroy = vi.fn();
                setImmediate(() => callback(res));
                const req = new EventEmitter();
                req.setTimeout = vi.fn();
                return req;
            });
            try {
                await expect(downloadSemble("/storage")).rejects.toThrow("untrusted domain");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
    describe("getSembleBinaryPath", () => {
        it("should return path when binary exists", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            try {
                const result = await getSembleBinaryPath("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should return undefined when binary does not exist", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockRejectedValue(new Error("ENOENT"));
            try {
                const result = await getSembleBinaryPath("/storage");
                expect(result).toBeUndefined();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should return undefined on unsupported platform", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            try {
                const result = await getSembleBinaryPath("/storage");
                expect(result).toBeUndefined();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should use correct binary name for windows", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "win32", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            try {
                const result = await getSembleBinaryPath("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble.exe"));
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
    describe("downloadSemble - zip extraction on Windows", () => {
        it("should use PowerShell Expand-Archive on Windows", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            vi.stubEnv("SystemRoot", "D:\\Windows");
            Object.defineProperty(process, "platform", { value: "win32", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            // Simulate successful download
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble.exe"));
                // Should call PowerShell for zip extraction
                expect(spawn).toHaveBeenCalledWith("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", expect.any(String)], expect.any(Object));
                // Should NOT call chmod on windows
                expect(fs.chmod).not.toHaveBeenCalled();
            }
            finally {
                vi.unstubAllEnvs();
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
    describe("downloadSemble - error handling edge cases", () => {
        it("should not throw when archive cleanup fails after successful extraction", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.access.mockResolvedValue(undefined);
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            fs.rm.mockRejectedValueOnce(new Error("archive cleanup failed"));
            try {
                const result = await downloadSemble("/storage");
                // Should still succeed — archive cleanup failure is ignored
                expect(result).toBe(path.join("/storage", "semble", "semble"));
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
    describe("downloadSemble - version tracking", () => {
        it("should re-download when installed version differs from SEMBLE_VERSION", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockResolvedValue("v0.2.0");
            fs.access.mockResolvedValue(undefined);
            // Simulate successful download
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                // Should remove old installation during atomic swap
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "semble"), {
                    recursive: true,
                    force: true,
                });
                // Should rename staging dir to final
                expect(fs.rename).toHaveBeenCalledWith(path.join("/storage", "semble.new"), path.join("/storage", "semble"));
                // Should download the new version
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("v0.4.1"), expect.any(Function));
                // Should write the new version file
                expect(fs.writeFile).toHaveBeenCalledWith(path.join("/storage", "semble.new", ".semble-version"), "v0.4.1", "utf-8");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should download a fresh package immediately after a version upgrade (version-prefixed archive path)", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockResolvedValue("v0.4.0");
            fs.readdir.mockResolvedValue([
                "v0.4.0-semble-linux-x64-fast.tar.gz",
                "semble-linux-x64-fast.tar.gz",
                "v0.4.1-semble-linux-x64-fast.tar.gz",
                "unrelated-file.txt",
            ]);
            fs.access.mockResolvedValue(undefined);
            // Simulate successful download
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                const versionedArchive = path.join("/storage", "v0.4.1-semble-linux-x64-fast.tar.gz");
                // A fresh download must happen after the version upgrade
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("v0.4.1"), expect.any(Function));
                // The release URL keeps the unversioned asset name
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("semble-linux-x64-fast.tar.gz"), expect.any(Function));
                // Extraction reads from the version-prefixed local cache path
                expect(spawn).toHaveBeenCalledWith("tar", expect.arrayContaining(["-xzf", versionedArchive]), expect.any(Object));
                // The stale archive is removed before the fresh download to guarantee
                // a clean package is verified against the new checksum.
                expect(fs.rm).toHaveBeenCalledWith(versionedArchive, { force: true });
                // The prior-version archive (v0.4.0-*) is swept by cleanupStaleArchives
                // after a successful install, so a version upgrade doesn't accumulate
                // orphaned packages on disk.
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "v0.4.0-semble-linux-x64-fast.tar.gz"), {
                    force: true,
                });
                // The legacy unversioned archive (pre-v0.4.0 cache layout) is also
                // swept, covering the v0.3.1 → v0.4.1 upgrade path.
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "semble-linux-x64-fast.tar.gz"), {
                    force: true,
                });
                // Unrelated files in the storage dir must not be touched.
                expect(fs.rm).not.toHaveBeenCalledWith(path.join("/storage", "unrelated-file.txt"), expect.anything());
                // The new version file is recorded
                expect(fs.writeFile).toHaveBeenCalledWith(path.join("/storage", "semble.new", ".semble-version"), "v0.4.1", "utf-8");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should skip download when installed version matches SEMBLE_VERSION and binary exists", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockResolvedValue("v0.4.1");
            fs.access.mockResolvedValue(undefined);
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                // Should NOT download
                expect(https.get).not.toHaveBeenCalled();
                // Should NOT remove the extract dir
                expect(fs.rm).not.toHaveBeenCalled();
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should re-download when version matches but binary is missing", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockResolvedValue("v0.4.1");
            // But binary is missing
            let accessCallCount = 0;
            fs.access.mockImplementation(() => {
                accessCallCount++;
                // First call: binary path check (miss), subsequent: staged binary verify (pass)
                if (accessCallCount === 1) {
                    return Promise.reject(new Error("ENOENT"));
                }
                return Promise.resolve(undefined);
            });
            // Simulate successful download
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                // Should download since binary was missing — pin the version tag so a
                // wrong SEMBLE_VERSION can't fetch a stale release unnoticed.
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("v0.4.1"), expect.any(Function));
                // Should rename staging to final
                expect(fs.rename).toHaveBeenCalledWith(path.join("/storage", "semble.new"), path.join("/storage", "semble"));
                // Should write version file again
                expect(fs.writeFile).toHaveBeenCalledWith(path.join("/storage", "semble.new", ".semble-version"), "v0.4.1", "utf-8");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should download when no version file exists (first install)", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            fs.access.mockResolvedValue(undefined);
            // Simulate successful download
            try {
                const result = await downloadSemble("/storage");
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                // First-install path: the download URL must target the current version.
                expect(https.get).toHaveBeenCalledWith(expect.stringContaining("v0.4.1"), expect.any(Function));
                // Should rename staging to final
                expect(fs.rename).toHaveBeenCalledWith(path.join("/storage", "semble.new"), path.join("/storage", "semble"));
                // Should write version file
                expect(fs.writeFile).toHaveBeenCalledWith(path.join("/storage", "semble.new", ".semble-version"), "v0.4.1", "utf-8");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
    describe("downloadSemble - stale archive cleanup", () => {
        it("should ignore readdir failures during stale-archive cleanup", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            fs.access.mockResolvedValue(undefined);
            fs.readdir.mockRejectedValue(new Error("EACCES"));
            try {
                const result = await downloadSemble("/storage");
                // Should still succeed — cleanup failure is swallowed
                expect(result).toBe(path.join("/storage", "semble", "semble"));
                expect(fs.readdir).toHaveBeenCalledWith("/storage");
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
        it("should preserve the current archive and unrelated files during cleanup", async () => {
            const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
            const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
            Object.defineProperty(process, "platform", { value: "linux", configurable: true });
            Object.defineProperty(process, "arch", { value: "x64", configurable: true });
            fs.readFile.mockRejectedValue(new Error("ENOENT"));
            fs.access.mockResolvedValue(undefined);
            fs.readdir.mockResolvedValue([
                "v0.4.1-semble-linux-x64-fast.tar.gz",
                "v0.4.0-semble-linux-x64-fast.tar.gz",
                "semble-linux-x64-fast.tar.gz",
                "unrelated.txt",
            ]);
            try {
                await downloadSemble("/storage");
                const currentArchive = path.join("/storage", "v0.4.1-semble-linux-x64-fast.tar.gz");
                // Stale versioned + legacy unversioned archives are swept
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "v0.4.0-semble-linux-x64-fast.tar.gz"), {
                    force: true,
                });
                expect(fs.rm).toHaveBeenCalledWith(path.join("/storage", "semble-linux-x64-fast.tar.gz"), {
                    force: true,
                });
                // The current archive is never swept by cleanupStaleArchives (it is
                // excluded by the currentArchivePath guard). It is unlinked only by
                // the pre-download partial-archive cleanup and the post-install
                // archive cleanup steps. unrelated.txt is never touched.
                expect(fs.rm).not.toHaveBeenCalledWith(path.join("/storage", "unrelated.txt"), expect.anything());
                // Sanity: the current archive path is never passed to the stale sweep.
                // It is unlinked exactly twice (pre-download cleanup + post-install
                // archive cleanup), never via cleanupStaleArchives.
                const currentRemovals = fs.rm.mock.calls.filter((c) => c[0] === currentArchive);
                expect(currentRemovals.length).toBe(2);
            }
            finally {
                if (originalPlatform)
                    Object.defineProperty(process, "platform", originalPlatform);
                if (originalArch)
                    Object.defineProperty(process, "arch", originalArch);
            }
        });
    });
});
//# sourceMappingURL=semble-downloader.spec.js.map