import axios from "axios";
import { ollamaDefaultModelInfo } from "@roo-code/types";
import { z } from "zod";
import { throwIfAborted } from "../utils/abort-signal";
import { getLoggableOrigin } from "../utils/endpoint-origin";
const OllamaModelDetailsSchema = z.object({
    family: z.string(),
    families: z.array(z.string()).nullable().optional(),
    format: z.string().optional(),
    parameter_size: z.string(),
    parent_model: z.string().optional(),
    quantization_level: z.string().optional(),
});
const OllamaModelSchema = z.object({
    details: OllamaModelDetailsSchema,
    digest: z.string().optional(),
    model: z.string(),
    modified_at: z.string().optional(),
    name: z.string(),
    size: z.number().optional(),
});
const _OllamaModelInfoResponseSchema = z.object({
    modelfile: z.string().optional(),
    parameters: z.string().optional(),
    template: z.string().optional(),
    details: OllamaModelDetailsSchema,
    model_info: z.record(z.string(), z.any()),
    capabilities: z.array(z.string()).optional(),
});
const OllamaModelsResponseSchema = z.object({
    models: z.array(OllamaModelSchema),
});
export const parseOllamaModel = (rawModel) => {
    const contextKey = Object.keys(rawModel.model_info).find((k) => k.includes("context_length"));
    const contextWindow = contextKey && typeof rawModel.model_info[contextKey] === "number" ? rawModel.model_info[contextKey] : undefined;
    // Filter out models that don't support tools. Models without tool capability won't work.
    const supportsTools = rawModel.capabilities?.includes("tools") ?? false;
    if (!supportsTools) {
        return null;
    }
    const modelInfo = Object.assign({}, ollamaDefaultModelInfo, {
        description: `Family: ${rawModel.details.family}, Context: ${contextWindow}, Size: ${rawModel.details.parameter_size}`,
        contextWindow: contextWindow || ollamaDefaultModelInfo.contextWindow,
        supportsPromptCache: true,
        supportsImages: rawModel.capabilities?.includes("vision"),
        // maxTokens represents max OUTPUT tokens, not the context window.
        // Setting it to the full contextWindow causes getModelMaxOutputTokens to
        // reserve 20% of the window for output, triggering premature condensing.
        // Inherit the sane default (4096) from ollamaDefaultModelInfo instead.
    });
    return modelInfo;
};
/**
 * Determines whether an Ollama endpoint is safe to carry an API key.
 *
 * Ollama's default installation listens on loopback, where plaintext HTTP is
 * the norm. API keys are secrets, though, and must not be sent in cleartext to
 * a remote host (CWE-319). Only HTTPS or a loopback host is considered safe
 * enough to attach the Authorization header.
 *
 * Shared by the axios fetcher (getOllamaModels) and the native provider
 * (NativeOllamaHandler), so this strict check gates credentials on both paths.
 */
export function isSecureOllamaEndpoint(baseUrl) {
    if (!URL.canParse(baseUrl)) {
        return false;
    }
    const url = new URL(baseUrl);
    if (url.protocol === "https:") {
        return true;
    }
    const host = url.hostname;
    return host === "localhost" || host === "[::1]" || isIpv4LoopbackHost(host);
}
/**
 * Strict 127.0.0.0/8 IPv4-loopback literal check. `host` comes from
 * `URL.hostname`, which is WHATWG-normalized (IPv4 literals carry no brackets
 * and no leading zeros), so the anchored octet check is exact. A loose
 * /^127\./ prefix would also match DNS names like `127.example.com`, letting
 * the key leak over cleartext HTTP (CWE-319).
 */
export function isIpv4LoopbackHost(host) {
    const octets = host.split(".");
    if (octets.length !== 4) {
        return false;
    }
    if (!octets.every((octet) => /^\d{1,3}$/.test(octet))) {
        return false;
    }
    const values = octets.map((octet) => Number(octet));
    return values[0] === 127 && values.every((value) => value <= 255);
}
const keyDropWarnedOrigins = new Set();
export async function getOllamaModels(baseUrl = "http://localhost:11434", apiKey, opts) {
    const models = {};
    // clearing the input can leave an empty string; use the default in that case
    baseUrl = baseUrl === "" ? "http://localhost:11434" : baseUrl;
    try {
        if (!URL.canParse(baseUrl)) {
            return models;
        }
        // Prepare headers with optional API key. The credential is only attached
        // when the endpoint is HTTPS or loopback; sending it over plaintext HTTP
        // to a remote host would leak it (CWE-319).
        const credentialGated = Boolean(apiKey && isSecureOllamaEndpoint(baseUrl));
        if (apiKey && !credentialGated) {
            // Model discovery runs on every request, so warn once per origin.
            const origin = getLoggableOrigin(baseUrl);
            if (!keyDropWarnedOrigins.has(origin)) {
                keyDropWarnedOrigins.add(origin);
                console.warn(`[Ollama] API key is set but the endpoint ${origin} is not https or loopback; the Authorization header is not sent.`);
            }
        }
        const headers = {};
        if (credentialGated) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }
        // A loopback HTTP endpoint carrying the key must bypass any HTTP proxy,
        // otherwise the proxy would see the bearer token in cleartext (CWE-319).
        // HTTPS endpoints keep normal proxy behavior (traffic stays encrypted).
        // Parsing is safe here: baseUrl is normalized ("" → default) above and
        // the !URL.canParse(baseUrl) guard returned early.
        const cleartextLoopback = credentialGated && new URL(baseUrl).protocol === "http:";
        const proxyConfig = cleartextLoopback ? { proxy: false } : {};
        const response = await axios.get(`${baseUrl}/api/tags`, {
            headers,
            ...proxyConfig,
            signal: opts?.signal,
        });
        const parsedResponse = OllamaModelsResponseSchema.safeParse(response.data);
        const modelInfoPromises = [];
        if (parsedResponse.success) {
            for (const ollamaModel of parsedResponse.data.models) {
                modelInfoPromises.push(axios
                    .post(`${baseUrl}/api/show`, {
                    model: ollamaModel.model,
                }, { headers, ...proxyConfig, signal: opts?.signal })
                    .then((ollamaModelInfo) => {
                    const modelInfo = parseOllamaModel(ollamaModelInfo.data);
                    // Only include models that support native tools
                    if (modelInfo) {
                        models[ollamaModel.name] = modelInfo;
                    }
                })
                    // A single failing /api/show request (corrupt model, timeout,
                    // server overload, etc.) must not reject the whole Promise.all
                    // and wipe out all otherwise healthy models. Log and swallow
                    // the individual failure so the remaining models still load.
                    .catch((error) => {
                    console.error(`Error fetching details for model ${ollamaModel.model}:`, error);
                }));
            }
            await Promise.all(modelInfoPromises);
        }
        else {
            console.error(`Error parsing Ollama models response: ${JSON.stringify(parsedResponse.error, null, 2)}`);
        }
    }
    catch (error) {
        if (error.code === "ECONNREFUSED") {
            console.warn(`Failed connecting to Ollama at ${getLoggableOrigin(baseUrl)}`);
        }
        else {
            console.error(`Error fetching Ollama models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`);
        }
    }
    // The per-model fan-out tolerates individual request failures, so an abort that
    // fires mid-fan-out surfaces through those swallowed rejections; without this
    // guard the caller would receive a partial catalog as a successful result.
    throwIfAborted(opts?.signal);
    return models;
}
//# sourceMappingURL=ollama.js.map