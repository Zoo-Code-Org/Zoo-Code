import { z } from "zod";
import { getOpenRouterModelEndpoints } from "../../api/providers/fetchers/openrouter";
import { getRecordedProviderUsage } from "../../api/providers/utils/rate-limit-tracker";
import { toRequestyServiceUrl } from "../../shared/utils/requesty";
const FETCH_TIMEOUT_MS = 10_000;
// Far above any real provider response. The cap stops a configured endpoint from filling host memory.
const MAX_BODY_BYTES = 1024 * 1024;
const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const openRouterKeyInfoSchema = z.object({
    data: z.object({
        label: z.string(),
        usage: z.number(),
        is_free_tier: z.boolean(),
        is_provisioning_key: z.boolean(),
        rate_limit: z.object({
            requests: z.number(),
            interval: z.string(),
        }),
        limit: z.number().nullable(),
    }),
});
const requestyKeyInfoSchema = z.object({
    name: z.string(),
    monthly_limit: z.string(),
    monthly_spend: z.string(),
    org_balance: z.string(),
    config: z.object({
        aliases: z.record(z.string(), z.any()).optional(),
    }),
});
async function readBoundedText(response) {
    // Count bytes as they arrive. Content-Length can be missing or wrong.
    const reader = response.body?.getReader();
    const chunks = [];
    let total = 0;
    while (reader) {
        const { done, value } = await reader.read();
        if (done)
            break;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
            await reader.cancel();
            throw new Error("Response body too large");
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
}
async function getJson(url, headers) {
    const response = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Request failed with status code ${response.status}`);
    }
    return JSON.parse(await readBoundedText(response));
}
async function getOpenRouterKeyInfo({ apiKey, baseUrl }) {
    if (!apiKey)
        return null;
    const body = await getJson(`${baseUrl || OPENROUTER_DEFAULT_BASE_URL}/key`, {
        Authorization: `Bearer ${apiKey}`,
    });
    const result = openRouterKeyInfoSchema.safeParse(body);
    if (!result.success) {
        console.error("OpenRouter API key info validation failed:", result.error);
        return null;
    }
    return result.data.data;
}
// Reuse the shared fetcher. It returns {} on failure, which the webview treats as no providers.
// The key is the provider label, so the webview select can show it.
async function getOpenRouterModelProviders({ modelId, baseUrl }) {
    if (!modelId)
        return {};
    const endpoints = await getOpenRouterModelEndpoints(modelId, { openRouterBaseUrl: baseUrl }, { untrustedBaseUrl: true, timeoutMs: FETCH_TIMEOUT_MS });
    return Object.fromEntries(Object.entries(endpoints).map(([label, info]) => [label, { ...info, label }]));
}
async function getRequestyKeyInfo({ apiKey, baseUrl }) {
    if (!apiKey)
        return null;
    let apiKeyUrl;
    try {
        apiKeyUrl = new URL("x/apikey", toRequestyServiceUrl(baseUrl, "api"));
    }
    catch {
        return null;
    }
    const body = await getJson(apiKeyUrl.toString(), {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
    });
    const result = requestyKeyInfoSchema.safeParse(body);
    if (!result.success) {
        console.error("Requesty API key info validation failed:", result.error);
        return null;
    }
    return result.data;
}
async function getProviderUsage({ provider, apiKey, baseUrl }) {
    if (!provider)
        return null;
    const normalized = provider.trim().toLowerCase();
    if (normalized === "openrouter") {
        const info = await getOpenRouterKeyInfo({ apiKey, baseUrl });
        if (!info)
            return null;
        const limits = [];
        if (info.limit !== null) {
            const remaining = Math.max(0, info.limit - info.usage);
            const remainingPercent = info.limit > 0 ? Math.max(0, Math.min(100, Math.round((remaining / info.limit) * 100))) : 0;
            limits.push({
                id: "budget",
                label: "Key limit",
                remainingPercent,
                valueText: `$${remaining.toFixed(2)} / $${info.limit.toFixed(2)}`,
            });
        }
        else {
            limits.push({
                id: "spend",
                label: "Spent",
                valueText: `$${info.usage.toFixed(2)}`,
            });
        }
        if (info.rate_limit?.requests > 0) {
            limits.push({
                id: "rate",
                label: "Request limit",
                valueText: `${info.rate_limit.requests} / ${info.rate_limit.interval}`,
            });
        }
        return {
            provider: normalized,
            title: info.label || "OpenRouter",
            limits,
            updatedAt: Date.now(),
        };
    }
    if (normalized === "requesty") {
        const info = await getRequestyKeyInfo({ apiKey, baseUrl });
        if (!info)
            return null;
        const limits = [];
        const limit = Number(info.monthly_limit);
        const spend = Number(info.monthly_spend);
        if (Number.isFinite(limit) && limit > 0 && Number.isFinite(spend)) {
            const remaining = Math.max(0, limit - spend);
            const remainingPercent = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
            limits.push({
                id: "monthly",
                label: "Monthly limit",
                remainingPercent,
                valueText: `$${remaining.toFixed(2)} / $${limit.toFixed(2)}`,
            });
        }
        if (info.org_balance) {
            limits.push({
                id: "balance",
                label: "Balance",
                valueText: `$${info.org_balance}`,
            });
        }
        return limits.length > 0
            ? {
                provider: normalized,
                title: info.name || "Requesty",
                limits,
                updatedAt: Date.now(),
            }
            : null;
    }
    if (normalized === "openai-codex") {
        try {
            const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth");
            const accessToken = await openAiCodexOAuthManager.getAccessToken();
            if (accessToken) {
                const accountId = await openAiCodexOAuthManager.getAccountId();
                const { fetchOpenAiCodexRateLimitInfo } = await import("../../integrations/openai-codex/rate-limits");
                const info = await fetchOpenAiCodexRateLimitInfo(accessToken, { accountId });
                const limits = [];
                const formatCodexWindowLabel = (minutes, fallback) => {
                    if (!minutes)
                        return fallback;
                    if (minutes >= 10_080)
                        return "Weekly limit";
                    if (minutes >= 1_440)
                        return "Daily limit";
                    if (minutes >= 60)
                        return `${Math.round(minutes / 60)}h limit`;
                    return `${Math.round(minutes)}m limit`;
                };
                if (info.primary) {
                    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - info.primary.usedPercent)));
                    limits.push({
                        id: "codex-primary",
                        label: formatCodexWindowLabel(info.primary.windowMinutes, "5h limit"),
                        remainingPercent,
                        valueText: `${remainingPercent}%`,
                        resetAtMs: info.primary.resetsAt,
                    });
                }
                if (info.secondary) {
                    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - info.secondary.usedPercent)));
                    limits.push({
                        id: "codex-secondary",
                        label: formatCodexWindowLabel(info.secondary.windowMinutes, "Weekly limit"),
                        remainingPercent,
                        valueText: `${remainingPercent}%`,
                        resetAtMs: info.secondary.resetsAt,
                    });
                }
                if (limits.length > 0) {
                    return {
                        provider: normalized,
                        title: info.planType ? `Codex (${info.planType})` : "Codex",
                        limits,
                        updatedAt: info.fetchedAt,
                    };
                }
            }
        }
        catch {
            // Fall back to any recorded response headers below.
        }
    }
    return getRecordedProviderUsage(normalized);
}
const fetchers = {
    openRouterKeyInfo: getOpenRouterKeyInfo,
    openRouterModelProviders: getOpenRouterModelProviders,
    requestyKeyInfo: getRequestyKeyInfo,
    providerUsage: getProviderUsage,
};
const isProviderInfoKind = (kind) => typeof kind === "string" && Object.hasOwn(fetchers, kind);
// Non-string params fail the parse, so a bad value never reaches a fetcher.
const providerInfoParamsSchema = z.object({
    provider: z.string().optional(),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    modelId: z.string().optional(),
});
/**
 * Fetch provider key and model info in the extension host so the webview CSP
 * needs no provider origins. The webview sends unsaved settings values, so the
 * handler reads credentials from the message, not from saved config.
 */
export async function handleRequestProviderInfo(provider, message) {
    const { kind, ...rawParams } = message.values ?? {};
    const parsed = providerInfoParamsSchema.safeParse(rawParams);
    if (!isProviderInfoKind(kind) || !parsed.success) {
        await provider.postMessageToWebview({
            type: "providerInfo",
            requestId: message.requestId,
            error: "Invalid provider info request",
        });
        return;
    }
    try {
        const data = await fetchers[kind](parsed.data);
        await provider.postMessageToWebview({ type: "providerInfo", requestId: message.requestId, values: { data } });
    }
    catch (error) {
        // Log the kind only. The error text can carry a configured URL.
        provider.log(`Failed to fetch provider info (${kind})`);
        console.error(`Error fetching provider info (${kind}):`, error instanceof Error ? error.name : "unknown");
        await provider.postMessageToWebview({
            type: "providerInfo",
            requestId: message.requestId,
            error: "Provider info request failed",
        });
    }
}
//# sourceMappingURL=providerInfoHandler.js.map