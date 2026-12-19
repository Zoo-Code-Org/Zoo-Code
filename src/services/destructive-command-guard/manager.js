import * as path from "path";
import { extractTarXzArchive, extractZipArchive } from "../managed-binary/archive";
import { downloadBinaryFile, isTrustedHttpsUrl, resolveTrustedRedirect as resolveManagedBinaryRedirect, verifySha256Checksum, } from "../managed-binary/download";
import { ensureManagedBinaryInstalled } from "../managed-binary/install";
import { DCG_ARCHIVES, DCG_DOWNLOAD_BASE_URL, DCG_TRUSTED_DOWNLOAD_DOMAINS, DCG_VERSION, } from "./constants";
const VERSION_FILE = ".dcg-version";
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export function getDcgArchiveInfo(platform = process.platform, arch = process.arch) {
    return DCG_ARCHIVES[`${platform}-${arch}`];
}
/** @internal Exported for focused implementation tests. */
export function isDcgSupportedPlatform(platform = process.platform, arch = process.arch) {
    return getDcgArchiveInfo(platform, arch) !== undefined;
}
/** @internal Exported for focused implementation tests. */
export function getDcgBinaryPath(storageDir, platform = process.platform, arch = process.arch) {
    const info = getDcgArchiveInfo(platform, arch);
    return info ? path.join(storageDir, "destructive-command-guard", info.binary) : undefined;
}
/** @internal Exported for focused implementation tests. */
export function isTrustedDownloadUrl(url) {
    return isTrustedHttpsUrl(url, DCG_TRUSTED_DOWNLOAD_DOMAINS);
}
/** @internal Exported for focused implementation tests. */
export function resolveTrustedRedirect(url, location, redirectsRemaining) {
    return resolveManagedBinaryRedirect(url, location, redirectsRemaining, {
        name: "DCG",
        trustedDomains: DCG_TRUSTED_DOWNLOAD_DOMAINS,
    });
}
export function downloadFile(url, destination, maxRedirects = 5) {
    return downloadBinaryFile(url, destination, {
        name: "DCG",
        trustedDomains: DCG_TRUSTED_DOWNLOAD_DOMAINS,
        timeoutMs: 120_000,
        maxRedirects,
        maxBytes: MAX_ARCHIVE_BYTES,
    });
}
export async function verifyChecksum(filePath, expected) {
    await verifySha256Checksum(filePath, expected, (actual) => new Error(`DCG archive checksum verification failed (got ${actual})`));
}
export async function extractSingleBinary(archivePath, stagingDir, info) {
    if (info.archive.endsWith(".zip")) {
        await extractZipArchive(archivePath, stagingDir);
        return;
    }
    await extractTarXzArchive(archivePath, stagingDir);
}
function installDcg(storageDir) {
    const info = getDcgArchiveInfo();
    if (!info) {
        console.warn(`[DCG] Unsupported platform: ${process.platform}-${process.arch}`);
        return Promise.resolve(undefined);
    }
    return ensureManagedBinaryInstalled({
        storageDir,
        id: "destructive-command-guard",
        version: DCG_VERSION,
        versionFile: VERSION_FILE,
        archiveName: info.archive,
        binaryName: info.binary,
        errorPrefix: "Failed to download DCG",
        download: (archivePath) => downloadFile(`${DCG_DOWNLOAD_BASE_URL}/${info.archive}`, archivePath),
        verifyArchive: (archivePath) => verifyChecksum(archivePath, info.sha256),
        extractArchive: (archivePath, stagingDir) => extractSingleBinary(archivePath, stagingDir, info),
    });
}
export function ensureDcgInstalled(storageDir) {
    return installDcg(storageDir);
}
//# sourceMappingURL=manager.js.map