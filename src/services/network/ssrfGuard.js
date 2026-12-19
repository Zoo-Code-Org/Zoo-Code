import dns from "node:dns/promises";
import net from "node:net";
export const BLOCKED_METADATA_HOSTS = new Set([
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
    "169.254.169.254",
    "fd00:ec2::254",
]);
const BLOCKED_LOCAL_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);
function parseMappedIpv4(lower) {
    if (!lower.startsWith("::ffff:")) {
        return undefined;
    }
    const mapped = lower.slice(7);
    if (net.isIPv4(mapped)) {
        return mapped;
    }
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
        const hi = Number.parseInt(hexMatch[1], 16);
        const lo = Number.parseInt(hexMatch[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    return undefined;
}
/**
 * Blocks unspecified and link-local/cloud-metadata IP ranges while leaving
 * loopback (`127.0.0.0/8`) and RFC1918 LAN addresses available for local dev servers
 * in the interactive browser tool.
 */
export function isBrowserBlockedIpAddress(ip) {
    const lower = ip.toLowerCase().trim();
    const mapped = parseMappedIpv4(lower);
    if (mapped) {
        return isBrowserBlockedIpAddress(mapped);
    }
    if (net.isIPv4(lower)) {
        const [a, b] = lower.split(".").map(Number);
        return a === 0 || (a === 169 && b === 254);
    }
    if (net.isIPv6(lower)) {
        if (lower === "::" || lower.startsWith("fd00:ec2::254")) {
            return true;
        }
        const firstGroup = lower.split(":")[0];
        if (firstGroup) {
            const firstHextet = Number.parseInt(firstGroup, 16);
            if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) {
                return true;
            }
        }
    }
    return false;
}
/**
 * Strict SSRF check for headless fetches (`fetch_url`): blocks loopback, private
 * networks, CGNAT, link-local, metadata, multicast, and reserved IP ranges.
 */
export function isPrivateOrRestrictedIp(ip) {
    const lower = ip.toLowerCase().trim();
    const mapped = parseMappedIpv4(lower);
    if (mapped) {
        return isPrivateOrRestrictedIp(mapped);
    }
    if (net.isIPv4(lower)) {
        const [a, b] = lower.split(".").map(Number);
        if (a === 0 || a === 10 || a === 127 || a >= 224) {
            return true;
        }
        if (a === 100 && b >= 64 && b <= 127) {
            return true;
        }
        if (a === 169 && b === 254) {
            return true;
        }
        if (a === 172 && b >= 16 && b <= 31) {
            return true;
        }
        if (a === 192 && b === 168) {
            return true;
        }
        if (a === 198 && (b === 18 || b === 19)) {
            return true;
        }
        return false;
    }
    if (net.isIPv6(lower)) {
        if (lower === "::" || lower === "::1") {
            return true;
        }
        const firstGroup = lower.split(":")[0];
        if (firstGroup) {
            const firstHextet = Number.parseInt(firstGroup, 16);
            // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
            if ((firstHextet >= 0xfc00 && firstHextet <= 0xfdff) ||
                (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) ||
                firstHextet >= 0xff00) {
                return true;
            }
        }
    }
    return false;
}
const TRANSIENT_DNS_CODES = new Set(["EAI_AGAIN", "ETIMEDOUT", "ECONNREFUSED"]);
function isTransientDnsError(error) {
    if (!error || typeof error !== "object") {
        return false;
    }
    const code = "code" in error ? String(error.code ?? "") : "";
    if (TRANSIENT_DNS_CODES.has(code)) {
        return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /\b(EAI_AGAIN|ETIMEDOUT)\b/i.test(message);
}
const defaultDnsLookup = async (hostname) => {
    try {
        return await dns.lookup(hostname, { all: true });
    }
    catch (firstError) {
        if (!isTransientDnsError(firstError)) {
            throw firstError;
        }
        // Retry once on transient libc getaddrinfo errors, then try IPv4-only lookup / c-ares resolve4
        // (still returning concrete IPs so private/restricted range checks remain enforced).
        await new Promise((resolve) => setTimeout(resolve, 150));
        try {
            return await dns.lookup(hostname, { all: true });
        }
        catch {
            try {
                return await dns.lookup(hostname, { family: 4, all: true });
            }
            catch {
                const ipv4Addrs = await dns.resolve4(hostname);
                return ipv4Addrs.map((address) => ({ address, family: 4 }));
            }
        }
    }
};
export async function validateSafeUrl(url, options = {}) {
    const { allowLocalDev = false, dnsLookup = defaultDnsLookup } = options;
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    }
    catch {
        throw new Error(`Invalid URL '${url}'. Include protocol, e.g. 'https://example.com'.`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error(`Unsupported URL protocol '${parsedUrl.protocol}'. Only http:// and https:// are allowed.`);
    }
    if (parsedUrl.username || parsedUrl.password) {
        throw new Error("URLs containing embedded credentials are blocked for security.");
    }
    const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!rawHost) {
        throw new Error(`Invalid URL '${url}': missing hostname.`);
    }
    if (BLOCKED_METADATA_HOSTS.has(rawHost)) {
        throw new Error(`Navigation to cloud metadata host '${rawHost}' is blocked for security.`);
    }
    if (!allowLocalDev) {
        if (BLOCKED_LOCAL_HOSTNAMES.has(rawHost) ||
            rawHost.endsWith(".localhost") ||
            rawHost.endsWith(".local") ||
            rawHost.endsWith(".internal")) {
            throw new Error(`Access to internal/local host '${rawHost}' is blocked for security.`);
        }
    }
    const isBlockedIp = allowLocalDev ? isBrowserBlockedIpAddress : isPrivateOrRestrictedIp;
    if (net.isIP(rawHost)) {
        if (isBlockedIp(rawHost)) {
            throw new Error(`Access to restricted IP address '${rawHost}' is blocked for security.`);
        }
        return parsedUrl;
    }
    if (allowLocalDev && rawHost === "localhost") {
        return parsedUrl;
    }
    try {
        let resolved;
        try {
            resolved = await dnsLookup(rawHost);
        }
        catch (firstLookupErr) {
            if (!isTransientDnsError(firstLookupErr) || dnsLookup === defaultDnsLookup) {
                throw firstLookupErr;
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
            resolved = await dnsLookup(rawHost);
        }
        if (resolved.some((entry) => isBlockedIp(entry.address))) {
            throw new Error(`Host '${rawHost}' resolved to a restricted/private IP address and was blocked.`);
        }
    }
    catch (error) {
        if (error instanceof Error && error.message.includes("blocked")) {
            throw error;
        }
        if (!allowLocalDev) {
            throw new Error(`Could not verify DNS resolution for '${rawHost}': ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return parsedUrl;
}
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
async function readBoundedResponseText(response, maxBytes) {
    if (!response.body) {
        const full = await response.text();
        const buf = Buffer.from(full, "utf8");
        if (buf.byteLength > maxBytes) {
            return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
        }
        return { text: full, truncated: false };
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            if (!value || value.byteLength === 0) {
                continue;
            }
            if (total + value.byteLength > maxBytes) {
                const remaining = maxBytes - total;
                if (remaining > 0) {
                    chunks.push(value.subarray(0, remaining));
                    total += remaining;
                }
                truncated = true;
                await reader.cancel().catch(() => { });
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    }
    finally {
        reader.releaseLock();
    }
    return {
        text: Buffer.concat(chunks, total).toString("utf8"),
        truncated,
    };
}
/**
 * Fetches an external HTTP(S) URL with SSRF protection on the initial request and
 * every manual redirect hop, bounded timeout, and bounded response size.
 */
export async function fetchSafeUrl(url, options = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const fetchImpl = options.fetchFn ?? fetch;
    let currentUrl = (await validateSafeUrl(url, { allowLocalDev: false, dnsLookup: options.dnsLookup })).toString();
    let method = options.method ?? "GET";
    let body = options.body;
    const deadline = Date.now() + timeoutMs;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            throw new Error(`Request timed out after ${timeoutMs}ms fetching ${url}`);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remainingMs);
        let response;
        try {
            response = await fetchImpl(currentUrl, {
                method,
                body: method === "POST" ? body : undefined,
                redirect: "manual",
                signal: controller.signal,
                headers: {
                    "User-Agent": "ZooCode/1.0 (+https://github.com/Wasdalt/Zoo-Code)",
                    Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
                    ...options.headers,
                },
            });
        }
        finally {
            clearTimeout(timer);
        }
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => { });
            const location = response.headers.get("location");
            if (!location) {
                throw new Error(`HTTP ${response.status} redirect without Location header from ${currentUrl}`);
            }
            if (hop === maxRedirects) {
                throw new Error(`Exceeded maximum redirect limit (${maxRedirects}) fetching ${url}`);
            }
            const nextUrl = new URL(location, currentUrl).toString();
            currentUrl = (await validateSafeUrl(nextUrl, { allowLocalDev: false, dnsLookup: options.dnsLookup })).toString();
            if (response.status !== 307 && response.status !== 308) {
                method = "GET";
                body = undefined;
            }
            continue;
        }
        const contentType = response.headers.get("content-type") ?? "text/plain";
        const { text, truncated } = await readBoundedResponseText(response, maxBytes);
        return {
            finalUrl: currentUrl,
            status: response.status,
            contentType,
            body: text,
            truncated,
        };
    }
    throw new Error(`Failed to fetch ${url}: redirect loop`);
}
const ENTITY_MAP = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
    "&mdash;": "—",
    "&ndash;": "–",
    "&hellip;": "...",
};
export function decodeHtmlEntities(input) {
    return input
        .replace(/&(amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip);|&#39;/gi, (m) => ENTITY_MAP[m.toLowerCase()] ?? m)
        .replace(/&#(\d+);/g, (_, dec) => {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    })
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
    });
}
export function extractHtmlTitle(html) {
    const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!match) {
        return undefined;
    }
    const cleaned = decodeHtmlEntities(match[1].replace(/\s+/g, " ").trim());
    return cleaned || undefined;
}
export function htmlToReadableText(html) {
    let text = html
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|svg|head|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, "\n")
        .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        const cleanLabel = label
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        return cleanLabel ? `${cleanLabel} (${href})` : href;
    })
        .replace(/<(h[1-6]|p|div|section|article|tr|li|blockquote|pre|br|hr)[^>]*>/gi, "\n")
        .replace(/<\/(h[1-6]|p|div|section|article|tr|li|blockquote|pre)>/gi, "\n")
        .replace(/<[^>]+>/g, " ");
    text = decodeHtmlEntities(text);
    return text
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
//# sourceMappingURL=ssrfGuard.js.map