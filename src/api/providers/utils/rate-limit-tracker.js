const usageSnapshots = new Map();
const normalizeProviderKey = (provider) => provider
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
function readHeader(headers, name) {
    if (typeof headers.get === "function") {
        const value = headers.get(name);
        return value === null ? undefined : value;
    }
    const record = headers;
    const direct = record[name] ?? record[name.toLowerCase()];
    if (Array.isArray(direct))
        return direct[0];
    return direct;
}
function parseFiniteNumber(raw) {
    if (!raw)
        return undefined;
    const num = Number(raw.trim());
    return Number.isFinite(num) ? num : undefined;
}
function parseResetTimestampMs(raw, nowMs) {
    if (!raw)
        return undefined;
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
        // Values > 1e12 are ms epoch, > 1e9 are s epoch, smaller values are relative seconds.
        if (numeric > 1e12)
            return numeric;
        if (numeric > 1e9)
            return numeric * 1000;
        if (numeric >= 0)
            return nowMs + numeric * 1000;
    }
    // Parse compact duration strings such as "6d19h", "4h4m", "1m30s", "500ms".
    let totalMs = 0;
    let matched = false;
    const pattern = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
    for (const match of trimmed.matchAll(pattern)) {
        matched = true;
        const amount = Number(match[1]);
        const unit = match[2].toLowerCase();
        if (unit === "ms")
            totalMs += amount;
        else if (unit === "s")
            totalMs += amount * 1000;
        else if (unit === "m")
            totalMs += amount * 60_000;
        else if (unit === "h")
            totalMs += amount * 3_600_000;
        else if (unit === "d")
            totalMs += amount * 86_400_000;
    }
    if (matched && totalMs > 0)
        return nowMs + totalMs;
    const parsedDate = Date.parse(trimmed);
    return Number.isFinite(parsedDate) ? parsedDate : undefined;
}
function formatWindowLabel(windowMinutes, fallback) {
    if (!windowMinutes || !Number.isFinite(windowMinutes))
        return fallback;
    if (windowMinutes >= 10_080)
        return "Weekly limit";
    if (windowMinutes >= 1_440) {
        const days = Math.round(windowMinutes / 1_440);
        return days === 1 ? "Daily limit" : `${days}d limit`;
    }
    if (windowMinutes >= 60) {
        const hours = Math.round(windowMinutes / 60);
        return `${hours}h limit`;
    }
    return `${Math.round(windowMinutes)}m limit`;
}
function formatCompactCount(value) {
    if (value >= 1_000_000)
        return `${(value / 1_000_000).toFixed(1).replace(".0", "")}M`;
    if (value >= 1_000)
        return `${(value / 1_000).toFixed(1).replace(".0", "")}K`;
    return String(Math.round(value));
}
function parseCodexWindow(headers, prefix, fallbackLabel, nowMs) {
    const usedPercent = parseFiniteNumber(readHeader(headers, `x-codex-${prefix}-used-percent`));
    if (usedPercent === undefined)
        return null;
    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
    const windowMinutes = parseFiniteNumber(readHeader(headers, `x-codex-${prefix}-window-minutes`));
    const resetSeconds = parseFiniteNumber(readHeader(headers, `x-codex-${prefix}-reset-after-seconds`));
    const resetAtSec = parseFiniteNumber(readHeader(headers, `x-codex-${prefix}-reset-at`));
    const resetAtMs = resetAtSec !== undefined
        ? resetAtSec * 1000
        : resetSeconds !== undefined
            ? nowMs + resetSeconds * 1000
            : undefined;
    return {
        id: `codex-${prefix}`,
        label: formatWindowLabel(windowMinutes, fallbackLabel),
        remainingPercent,
        valueText: `${remainingPercent}%`,
        resetAtMs,
    };
}
export function parseRateLimitHeaders(provider, headers, nowMs = Date.now()) {
    const limits = [];
    const codexPrimary = parseCodexWindow(headers, "primary", "Window limit", nowMs);
    const codexSecondary = parseCodexWindow(headers, "secondary", "Weekly limit", nowMs);
    if (codexPrimary)
        limits.push(codexPrimary);
    if (codexSecondary)
        limits.push(codexSecondary);
    if (limits.length === 0) {
        const reqRemaining = parseFiniteNumber(readHeader(headers, "x-ratelimit-remaining-requests")) ??
            parseFiniteNumber(readHeader(headers, "anthropic-ratelimit-requests-remaining"));
        const reqLimit = parseFiniteNumber(readHeader(headers, "x-ratelimit-limit-requests")) ??
            parseFiniteNumber(readHeader(headers, "anthropic-ratelimit-requests-limit"));
        const reqReset = readHeader(headers, "x-ratelimit-reset-requests") ??
            readHeader(headers, "anthropic-ratelimit-requests-reset");
        if (reqRemaining !== undefined && reqLimit !== undefined && reqLimit > 0) {
            const remainingPercent = Math.max(0, Math.min(100, Math.round((reqRemaining / reqLimit) * 100)));
            limits.push({
                id: "requests",
                label: "Request limit",
                remainingPercent,
                valueText: `${formatCompactCount(reqRemaining)} / ${formatCompactCount(reqLimit)}`,
                resetAtMs: parseResetTimestampMs(reqReset, nowMs),
            });
        }
        const tokRemaining = parseFiniteNumber(readHeader(headers, "x-ratelimit-remaining-tokens")) ??
            parseFiniteNumber(readHeader(headers, "anthropic-ratelimit-tokens-remaining"));
        const tokLimit = parseFiniteNumber(readHeader(headers, "x-ratelimit-limit-tokens")) ??
            parseFiniteNumber(readHeader(headers, "anthropic-ratelimit-tokens-limit"));
        const tokReset = readHeader(headers, "x-ratelimit-reset-tokens") ?? readHeader(headers, "anthropic-ratelimit-tokens-reset");
        if (tokRemaining !== undefined && tokLimit !== undefined && tokLimit > 0) {
            const remainingPercent = Math.max(0, Math.min(100, Math.round((tokRemaining / tokLimit) * 100)));
            limits.push({
                id: "tokens",
                label: "Token limit",
                remainingPercent,
                valueText: `${formatCompactCount(tokRemaining)} / ${formatCompactCount(tokLimit)}`,
                resetAtMs: parseResetTimestampMs(tokReset, nowMs),
            });
        }
    }
    if (limits.length === 0)
        return null;
    const planType = readHeader(headers, "x-codex-plan-type");
    return {
        provider: normalizeProviderKey(provider),
        title: planType ? `${provider} (${planType})` : undefined,
        limits,
        updatedAt: nowMs,
    };
}
export function recordProviderRateLimitHeaders(provider, headers) {
    if (!headers)
        return;
    const parsed = parseRateLimitHeaders(provider, headers);
    if (parsed) {
        usageSnapshots.set(normalizeProviderKey(provider), parsed);
    }
}
export function getRecordedProviderUsage(provider) {
    return usageSnapshots.get(normalizeProviderKey(provider)) ?? null;
}
/**
 * Unwraps an OpenAI SDK APIPromise via `.withResponse()` when available so
 * rate-limit headers can be recorded without breaking mocked test clients.
 */
export async function unwrapWithRateLimitHeaders(provider, apiCall) {
    const candidate = apiCall;
    if (candidate && typeof candidate.withResponse === "function") {
        const { data, response } = await candidate.withResponse();
        recordProviderRateLimitHeaders(provider, response?.headers);
        return data;
    }
    return await apiCall;
}
//# sourceMappingURL=rate-limit-tracker.js.map