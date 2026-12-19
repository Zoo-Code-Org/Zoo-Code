import * as https from "node:https";
import * as zlib from "node:zlib";
import { z } from "zod";
import { providerIdentifiers } from "@roo-code/types";
import { createAbortError, throwIfAborted } from "../utils/abort-signal";
export const MODELS_DEV_API_URL = "https://models.dev/api.json";
const MODELS_DEV_TIMEOUT_MS = 8_000;
const MODELS_DEV_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_REDIRECTS = 3;
const modelsDevEntrySchema = z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    attachment: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    reasoning_options: z
        .array(z.object({
        type: z.string().optional(),
        values: z.array(z.string()).optional(),
    }))
        .optional(),
    tool_call: z.boolean().optional(),
    modalities: z
        .object({
        input: z.array(z.string()).optional(),
        output: z.array(z.string()).optional(),
    })
        .optional(),
    limit: z
        .object({
        context: z.number().optional(),
        output: z.number().optional(),
    })
        .optional(),
    cost: z
        .object({
        input: z.number().optional(),
        output: z.number().optional(),
        cache_read: z.number().optional(),
        cache_write: z.number().optional(),
    })
        .optional(),
});
const VALID_REASONING_EFFORTS = new Set([
    "disable",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);
/** Mapping from Zoo-Code provider identifiers to `models.dev` provider keys. */
const ZOO_PROVIDER_TO_MODELS_DEV = {
    [providerIdentifiers.commandCode]: ["commandcode"],
    [providerIdentifiers.deepseek]: ["deepseek"],
    [providerIdentifiers.moonshot]: ["moonshotai", "moonshotai-cn"],
    [providerIdentifiers.kimiCode]: ["kimi-code-plan-global", "kimi-code-plan-cn", "moonshotai"],
    [providerIdentifiers.opencodeGo]: ["opencode-go", "opencode"],
    [providerIdentifiers.openrouter]: ["openrouter"],
    [providerIdentifiers.vercelAiGateway]: ["vercel"],
    [providerIdentifiers.fireworks]: ["fireworks-ai"],
    [providerIdentifiers.friendli]: ["friendli"],
    [providerIdentifiers.baseten]: ["baseten"],
    [providerIdentifiers.sambanova]: ["sambanova"],
    [providerIdentifiers.poe]: ["poe"],
    [providerIdentifiers.requesty]: ["requesty"],
    [providerIdentifiers.bedrock]: ["amazon-bedrock"],
};
/** Mapping from model ID vendor prefixes to preferred upstream `models.dev` providers. */
const VENDOR_PREFIX_TO_MODELS_DEV = {
    deepseek: ["deepseek"],
    openai: ["openai", "github-copilot"],
    google: ["google", "google-vertex"],
    anthropic: ["anthropic"],
    "zai-org": ["zai", "zhipuai"],
    "z-ai": ["zai", "zhipuai"],
    minimax: ["minimax", "minimax-cn"],
    qwen: ["alibaba", "alibaba-cn"],
    moonshotai: ["moonshotai", "moonshotai-cn"],
    mistral: ["mistral"],
    mistralai: ["mistral"],
    xai: ["xai"],
    meta: ["meta"],
    amazon: ["amazon-bedrock", "llmgateway"],
    subquadratic: ["subq", "opencode-go"],
    stepfun: ["stepfun"],
};
const CANONICAL_AGGREGATORS = ["kilo", "openrouter", "vercel", "opencode", "opencode-go", "github-copilot"];
const SPEED_TIER_SUFFIX = /-(?:ultrafast|fast|turbo|highspeed)$/i;
const VARIANT_SUFFIX = /(?::(?:free|extended|thinking|exacto|tee)|\s*\(latest\))$/i;
let cachedCatalog;
let inFlightCatalog;
/**
 * Clears cached `models.dev` data.
 * @internal
 */
export function clearModelsDevCache() {
    cachedCatalog = undefined;
    inFlightCatalog = undefined;
}
const normalizeModelKey = (id) => id
    .trim()
    .toLowerCase()
    .replace(/\s*\(latest\)\s*$/i, "")
    .replace(VARIANT_SUFFIX, "")
    .replace(/^models\//, "");
const extractLeaf = (normalizedId) => {
    const slashIdx = normalizedId.lastIndexOf("/");
    return slashIdx >= 0 ? normalizedId.slice(slashIdx + 1) : normalizedId;
};
export const hasImageModality = (input) => Boolean(input?.some((modality) => /image|vision/i.test(modality)));
/** Extracts UI-compatible reasoning support flags from a `models.dev` entry. */
export function extractModelsDevReasoning(entry) {
    if (entry.reasoning === false) {
        return {};
    }
    const effortOption = entry.reasoning_options?.find((opt) => opt.type === "effort" && opt.values?.length);
    if (effortOption?.values) {
        const values = effortOption.values.filter((value) => VALID_REASONING_EFFORTS.has(value));
        if (values.length > 0) {
            const hasOffValue = values.includes("disable") || values.includes("none");
            return {
                supportsReasoningEffort: hasOffValue ? values : ["disable", ...values],
            };
        }
    }
    const hasToggleOnly = entry.reasoning_options?.some((opt) => opt.type === "toggle");
    if (hasToggleOnly && entry.reasoning === true) {
        return { supportsReasoningBinary: true };
    }
    if (entry.reasoning === true) {
        return { supportsReasoningEffort: true };
    }
    return {};
}
function parseCatalog(raw) {
    if (!raw || typeof raw !== "object") {
        return undefined;
    }
    const byProvider = new Map();
    const normalizedByProvider = new Map();
    const leafByProvider = new Map();
    for (const [providerKey, providerValue] of Object.entries(raw)) {
        if (!providerValue || typeof providerValue !== "object")
            continue;
        const rawModels = providerValue.models;
        if (!rawModels || typeof rawModels !== "object")
            continue;
        const exactMap = new Map();
        const normalizedMap = new Map();
        const leafMap = new Map();
        for (const [modelId, rawModel] of Object.entries(rawModels)) {
            const parsed = modelsDevEntrySchema.safeParse(rawModel);
            if (!parsed.success)
                continue;
            exactMap.set(modelId, parsed.data);
            const norm = normalizeModelKey(modelId);
            if (!normalizedMap.has(norm)) {
                normalizedMap.set(norm, parsed.data);
            }
            const leaf = extractLeaf(norm);
            if (!leafMap.has(leaf)) {
                leafMap.set(leaf, parsed.data);
            }
        }
        if (exactMap.size > 0) {
            byProvider.set(providerKey, exactMap);
            normalizedByProvider.set(providerKey, normalizedMap);
            leafByProvider.set(providerKey, leafMap);
        }
    }
    return byProvider.size > 0 ? { byProvider, normalizedByProvider, leafByProvider } : undefined;
}
function fetchJsonOverHttps(url, redirectsLeft = MAX_REDIRECTS) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                "User-Agent": "zoo-code/1.0",
                Accept: "application/json",
                "Accept-Encoding": "gzip, deflate, br",
            },
            timeout: MODELS_DEV_TIMEOUT_MS,
        }, (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const nextUrl = new URL(res.headers.location, url).toString();
                fetchJsonOverHttps(nextUrl, redirectsLeft - 1).then(resolve, reject);
                return;
            }
            if (status < 200 || status >= 300) {
                res.resume();
                reject(new Error(`models.dev HTTP ${status}`));
                return;
            }
            const encoding = res.headers["content-encoding"];
            const stream = encoding === "gzip"
                ? res.pipe(zlib.createGunzip())
                : encoding === "deflate"
                    ? res.pipe(zlib.createInflate())
                    : encoding === "br"
                        ? res.pipe(zlib.createBrotliDecompress())
                        : res;
            const chunks = [];
            stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            stream.on("end", () => {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                }
                catch (err) {
                    reject(err);
                }
            });
            stream.on("error", reject);
        });
        req.on("timeout", () => {
            req.destroy(new Error("models.dev request timed out"));
        });
        req.on("error", reject);
    });
}
async function raceWithAbort(promise, signal) {
    throwIfAborted(signal);
    if (!signal) {
        return promise;
    }
    return await new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError("models.dev"));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
        });
    });
}
/**
 * Fetches and caches the public `models.dev` catalog (`models.dev/api.json`).
 * Returns `undefined` silently on network/parse failures unless the caller's
 * abort signal was triggered.
 */
export async function fetchModelsDevCatalog(signal) {
    throwIfAborted(signal);
    const now = Date.now();
    if (cachedCatalog && cachedCatalog.expiresAt > now) {
        return cachedCatalog.data;
    }
    if (!inFlightCatalog) {
        inFlightCatalog = (async () => {
            try {
                const raw = await fetchJsonOverHttps(MODELS_DEV_API_URL);
                const parsed = parseCatalog(raw);
                if (parsed) {
                    cachedCatalog = {
                        data: parsed,
                        expiresAt: Date.now() + MODELS_DEV_CACHE_TTL_MS,
                    };
                    return parsed;
                }
            }
            catch {
                // Best-effort metadata enrichment; callers fall back to upstream /models or heuristics.
            }
            finally {
                inFlightCatalog = undefined;
            }
            return cachedCatalog?.data;
        })();
    }
    return await raceWithAbort(inFlightCatalog, signal);
}
function lookupInProvider(catalog, providerKey, candidateIds, allowBaseTierStrip) {
    const exactMap = catalog.byProvider.get(providerKey);
    const normalizedMap = catalog.normalizedByProvider.get(providerKey);
    const leafMap = catalog.leafByProvider.get(providerKey);
    if (!exactMap || !normalizedMap || !leafMap) {
        return undefined;
    }
    for (const candidate of candidateIds) {
        const exact = exactMap.get(candidate);
        if (exact)
            return exact;
        const norm = normalizeModelKey(candidate);
        const normalizedHit = normalizedMap.get(norm);
        if (normalizedHit)
            return normalizedHit;
        const leaf = extractLeaf(norm);
        const leafHit = leafMap.get(leaf);
        if (leafHit)
            return leafHit;
        if (allowBaseTierStrip) {
            const baseLeaf = leaf.replace(SPEED_TIER_SUFFIX, "");
            if (baseLeaf !== leaf) {
                const baseHit = leafMap.get(baseLeaf);
                if (baseHit)
                    return baseHit;
            }
        }
    }
    return undefined;
}
/**
 * Resolves `modelId` against `models.dev`, checking the mapped provider first
 * (`isProviderSpecific: true`) and falling back to canonical upstream/aggregator
 * entries (`isProviderSpecific: false`).
 */
export function resolveModelsDevMatch(catalog, provider, modelId, extraCandidateIds = []) {
    if (!catalog) {
        return undefined;
    }
    const candidates = [modelId, ...extraCandidateIds].filter((id) => Boolean(id?.trim()));
    const primaryProviders = ZOO_PROVIDER_TO_MODELS_DEV[provider] ?? [];
    for (const providerKey of primaryProviders) {
        const entry = lookupInProvider(catalog, providerKey, candidates, false);
        if (entry) {
            return { entry, providerKey, isProviderSpecific: true };
        }
    }
    // Cross-provider canonical search: check explicit vendor hint first, then
    // major aggregators, then remaining providers.
    const canonicalQueue = [];
    const seen = new Set(primaryProviders);
    const enqueue = (key) => {
        if (!seen.has(key) && catalog.byProvider.has(key)) {
            seen.add(key);
            canonicalQueue.push(key);
        }
    };
    for (const candidate of candidates) {
        const lower = candidate.toLowerCase();
        const slashIdx = lower.indexOf("/");
        if (slashIdx > 0) {
            const vendor = lower.slice(0, slashIdx);
            for (const mapped of VENDOR_PREFIX_TO_MODELS_DEV[vendor] ?? []) {
                enqueue(mapped);
            }
        }
    }
    for (const aggregator of CANONICAL_AGGREGATORS) {
        enqueue(aggregator);
    }
    for (const providerKey of catalog.byProvider.keys()) {
        enqueue(providerKey);
    }
    for (const providerKey of canonicalQueue) {
        const entry = lookupInProvider(catalog, providerKey, candidates, false);
        if (entry) {
            return { entry, providerKey, isProviderSpecific: false };
        }
    }
    for (const providerKey of [...primaryProviders, ...canonicalQueue]) {
        const entry = lookupInProvider(catalog, providerKey, candidates, true);
        if (entry) {
            return { entry, providerKey, isProviderSpecific: false };
        }
    }
    return undefined;
}
/**
 * Merges missing capability, limit, reasoning, and pricing fields from a resolved
 * `models.dev` match into a `ModelInfo` record without clobbering explicit upstream values.
 */
export function enrichModelInfoFromModelsDev(modelId, info, match, options = {}) {
    if (!match) {
        return info;
    }
    const { entry, isProviderSpecific } = match;
    const next = { ...info };
    if (!options.hasExplicitImages && entry.modalities?.input) {
        next.supportsImages = hasImageModality(entry.modalities.input);
    }
    if (options.fillMaxTokens && entry.limit?.output && entry.limit.output > 0) {
        next.maxTokens = entry.limit.output;
    }
    if ((!next.contextWindow || next.contextWindow <= 0) && entry.limit?.context && entry.limit.context > 0) {
        next.contextWindow = entry.limit.context;
    }
    if (entry.tool_call === false && next.supportsToolCalling === undefined) {
        next.supportsToolCalling = false;
    }
    if (!next.description && entry.description) {
        next.description = entry.description;
    }
    if (!next.displayName && entry.name) {
        next.displayName = entry.name.replace(/\s*\(latest\)\s*$/i, "");
    }
    if (options.fillReasoning !== false &&
        next.supportsReasoningEffort === undefined &&
        !next.supportsReasoningBudget &&
        !next.supportsReasoningBinary) {
        const reasoning = extractModelsDevReasoning(entry);
        if (reasoning.supportsReasoningEffort !== undefined) {
            next.supportsReasoningEffort = reasoning.supportsReasoningEffort;
        }
        if (reasoning.supportsReasoningBinary) {
            next.supportsReasoningBinary = true;
        }
    }
    const cost = entry.cost;
    const hasCacheCost = cost?.cache_read !== undefined || cost?.cache_write !== undefined;
    const isFreeVariant = modelId.toLowerCase().endsWith(":free");
    if (hasCacheCost && !next.supportsPromptCache && (isProviderSpecific || options.allowCanonicalPromptCache)) {
        next.supportsPromptCache = true;
    }
    if (options.allowPricing !== false) {
        if (isFreeVariant) {
            next.isFree = true;
            if (next.inputPrice === undefined)
                next.inputPrice = 0;
            if (next.outputPrice === undefined)
                next.outputPrice = 0;
        }
        else if (isProviderSpecific && cost) {
            if (next.inputPrice === undefined && cost.input !== undefined) {
                next.inputPrice = cost.input;
            }
            if (next.outputPrice === undefined && cost.output !== undefined) {
                next.outputPrice = cost.output;
            }
            if (next.cacheReadsPrice === undefined && cost.cache_read !== undefined) {
                next.cacheReadsPrice = cost.cache_read;
            }
            if (next.cacheWritesPrice === undefined && cost.cache_write !== undefined) {
                next.cacheWritesPrice = cost.cache_write;
            }
            if (cost.input === 0 && cost.output === 0) {
                next.isFree = true;
            }
        }
    }
    return next;
}
//# sourceMappingURL=modelsDev.js.map