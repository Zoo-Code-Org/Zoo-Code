import { promises as fs } from "node:fs";
import OpenAI from "openai";
import * as os from "os";
import * as path from "path";
import { qwenCodeModels, qwenCodeDefaultModelId } from "@roo-code/types";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { BaseProvider } from "./base-provider";
import { RequestConfigBuilder } from "./config-builder/request-config-builder";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
import { mergeAbortSignalAndTimeout, throwIfAborted, createAbortError, isRequestAborted, settleOnAbort, createTimeoutError, isTimeoutAbort, } from "./utils/abort-signal";
const QWEN_OAUTH_BASE_URL = "https://chat.qwen.ai";
const QWEN_OAUTH_TOKEN_ENDPOINT = `${QWEN_OAUTH_BASE_URL}/api/v1/oauth2/token`;
const QWEN_OAUTH_CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56";
const QWEN_DIR = ".qwen";
const QWEN_CREDENTIAL_FILENAME = "oauth_creds.json";
function getQwenCachedCredentialPath(customPath) {
    if (customPath) {
        // Support custom path that starts with ~/ or is absolute
        if (customPath.startsWith("~/")) {
            return path.join(os.homedir(), customPath.slice(2));
        }
        return path.resolve(customPath);
    }
    return path.join(os.homedir(), QWEN_DIR, QWEN_CREDENTIAL_FILENAME);
}
function objectToUrlEncoded(data) {
    return Object.keys(data)
        .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(data[key])}`)
        .join("&");
}
export class QwenCodeHandler extends BaseProvider {
    options;
    credentials = null;
    client;
    refreshPromise = null;
    credentialLoad = null;
    constructor(options) {
        super();
        this.options = options;
    }
    ensureClient() {
        if (!this.client) {
            // Create the client instance with dummy key initially
            // The API key will be updated dynamically via ensureAuthenticated
            this.client = new OpenAI({
                apiKey: "dummy-key-will-be-replaced",
                baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
                defaultHeaders: {
                    "User-Agent": `QwenCode/1.0.0 (${os.platform()}; ${os.arch()})`,
                    "X-DashScope-CacheControl": "enable",
                    "X-DashScope-UserAgent": `QwenCode/1.0.0 (${os.platform()}; ${os.arch()})`,
                    "X-DashScope-AuthType": "qwen-oauth",
                },
                timeout: this.timeoutMs,
            });
        }
        return this.client;
    }
    async loadCachedQwenCredentials() {
        try {
            const keyFile = getQwenCachedCredentialPath(this.options.qwenCodeOauthPath);
            const credsStr = await fs.readFile(keyFile, "utf-8");
            return JSON.parse(credsStr);
        }
        catch (error) {
            console.error(`Error reading or parsing credentials file at ${getQwenCachedCredentialPath(this.options.qwenCodeOauthPath)}`);
            throw new Error(`Failed to load Qwen OAuth credentials: ${error}`);
        }
    }
    async refreshAccessToken(credentials) {
        // If a refresh is already in progress, return the existing promise
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        // Create a new refresh promise
        this.refreshPromise = this.doRefreshAccessToken(credentials);
        try {
            const result = await this.refreshPromise;
            return result;
        }
        finally {
            // Clear the promise after completion (success or failure)
            this.refreshPromise = null;
        }
    }
    async doRefreshAccessToken(credentials) {
        if (!credentials.refresh_token) {
            throw new Error("No refresh token available in credentials.");
        }
        const bodyData = {
            grant_type: "refresh_token",
            refresh_token: credentials.refresh_token,
            client_id: QWEN_OAUTH_CLIENT_ID,
        };
        const response = await fetch(QWEN_OAUTH_TOKEN_ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json",
            },
            body: objectToUrlEncoded(bodyData),
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Token refresh failed: ${response.status} ${response.statusText}. Response: ${errorText}`);
        }
        const tokenData = await response.json();
        if (tokenData.error) {
            throw new Error(`Token refresh failed: ${tokenData.error} - ${tokenData.error_description}`);
        }
        const newCredentials = {
            ...credentials,
            access_token: tokenData.access_token,
            token_type: tokenData.token_type,
            refresh_token: tokenData.refresh_token || credentials.refresh_token,
            expiry_date: Date.now() + tokenData.expires_in * 1000,
        };
        const filePath = getQwenCachedCredentialPath(this.options.qwenCodeOauthPath);
        try {
            await fs.writeFile(filePath, JSON.stringify(newCredentials, null, 2));
        }
        catch (error) {
            console.error("Failed to save refreshed credentials:", error);
            // Continue with the refreshed token in memory even if file write fails
        }
        // Keep the in-memory credentials current even when the waiting caller's
        // assignment is skipped: if its settleOnAbort wait rejects on abort
        // before this shared refresh settles, the caller never assigns
        // this.credentials, and a later request would reuse the stale token and
        // trigger a second 401 refresh for a token we already hold.
        this.credentials = newCredentials;
        return newCredentials;
    }
    isTokenValid(credentials) {
        const TOKEN_REFRESH_BUFFER_MS = 30 * 1000; // 30s buffer
        if (!credentials.expiry_date) {
            return false;
        }
        return Date.now() < credentials.expiry_date - TOKEN_REFRESH_BUFFER_MS;
    }
    async ensureAuthenticated() {
        if (!this.credentials) {
            // Share the in-flight credential load the same way refreshAccessToken
            // shares its refresh: a cancellation cuts only the caller's wait
            // (settleOnAbort), the load keeps running, and a second request that
            // starts while the first load continues reuses it instead of
            // duplicating credential I/O. Cleared once the load settles (success
            // or failure), so a failed load is retried by the next request.
            if (!this.credentialLoad) {
                this.credentialLoad = this.loadCachedQwenCredentials().finally(() => {
                    this.credentialLoad = null;
                });
            }
            this.credentials = await this.credentialLoad;
        }
        if (!this.isTokenValid(this.credentials)) {
            this.credentials = await this.refreshAccessToken(this.credentials);
        }
        // After authentication, update the apiKey and baseURL on the existing client
        const client = this.ensureClient();
        client.apiKey = this.credentials.access_token;
        client.baseURL = this.getBaseUrl(this.credentials);
    }
    getBaseUrl(creds) {
        let baseUrl = creds.resource_url || "https://dashscope.aliyuncs.com/compatible-mode/v1";
        if (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://")) {
            baseUrl = `https://${baseUrl}`;
        }
        return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
    }
    async callApiWithRetry(apiCall, externalSignal) {
        try {
            return await apiCall();
        }
        catch (error) {
            // An aborted request must never be retried: normalize it to the
            // Task.ts abort contract (name "AbortError", message ending in
            // "aborted") instead of rethrowing the raw SDK abort error.
            if (isRequestAborted(error, externalSignal)) {
                throw createAbortError("Qwen Code");
            }
            // The catch binding is unknown, so read the OpenAI SDK's APIError
            // `status` through a narrow shape; a non-object throw yields
            // undefined and falls through to the rethrow below.
            const status = error?.status;
            if (status === 401) {
                // Token expired, refresh and retry. The retry reuses apiCall’s
                // captured request options, so it carries the same abort signal.
                // (An already-aborted request is normalized above and never
                // reaches this branch.)
                // Race the refresh wait against the caller’s signal so a stop
                // settles promptly instead of blocking on the token endpoint.
                // The shared refresh keeps running; only this wait is cut (same
                // semantics as the ensureAuthenticated wait in
                // createMessage/completePrompt). An abort landing after the refresh
                // settles is caught by the retried request’s own abort
                // normalization below (the request carries the already-aborted
                // signal, so the SDK rejects it as an abort error).
                this.credentials = await settleOnAbort(this.refreshAccessToken(this.credentials), externalSignal, "Qwen Code");
                const client = this.ensureClient();
                client.apiKey = this.credentials.access_token;
                client.baseURL = this.getBaseUrl(this.credentials);
                // A stop can also land while the retried request itself is in
                // flight; that rejection must go through the same abort
                // normalization as the first attempt instead of escaping as the
                // raw SDK abort error.
                try {
                    return await apiCall();
                }
                catch (retryError) {
                    if (isRequestAborted(retryError, externalSignal)) {
                        throw createAbortError("Qwen Code");
                    }
                    throw retryError;
                }
            }
            else {
                throw error;
            }
        }
    }
    async *createMessage(systemPrompt, messages, metadata) {
        // Fast-fail if the caller’s stop signal already fired before we started.
        throwIfAborted(metadata?.abortSignal);
        // Request-local abort controller — a class field would outlive this
        // request and let concurrent requests abort each other.
        const requestController = new AbortController();
        const onExternalAbort = () => {
            requestController.abort();
        };
        const externalSignal = metadata?.abortSignal;
        if (externalSignal) {
            externalSignal.addEventListener("abort", onExternalAbort);
        }
        try {
            // A stop can land while the credential load or the token refresh
            // below is still in flight; race the auth wait against the
            // request-local signal so the caller settles promptly instead of
            // waiting for credential I/O. The shared refresh keeps running —
            // only this wait is cut.
            await settleOnAbort(this.ensureAuthenticated(), requestController.signal, "Qwen Code");
            const client = this.ensureClient();
            const model = this.getModel();
            const systemMessage = {
                role: "system",
                content: systemPrompt,
            };
            const convertedMessages = [systemMessage, ...convertToOpenAiMessages(messages)];
            const requestOptions = {
                model: model.id,
                temperature: 0,
                messages: convertedMessages,
                stream: true,
                stream_options: { include_usage: true },
                max_completion_tokens: model.info.maxTokens,
                tools: this.convertToolsForOpenAI(metadata?.tools),
                tool_choice: metadata?.tool_choice,
                parallel_tool_calls: metadata?.parallelToolCalls ?? true,
            };
            // Bridge the request-local signal into the SDK request options so
            // the in-flight request (and any 401 retry) can be cancelled.
            const createOptions = new RequestConfigBuilder()
                .setOption("signal", requestController.signal)
                .build();
            const stream = await this.callApiWithRetry(() => client.chat.completions.create(requestOptions, createOptions), externalSignal);
            let fullContent = "";
            const activeToolCallIds = new Set();
            for await (const apiChunk of stream) {
                const delta = apiChunk.choices[0]?.delta ?? {};
                const finishReason = apiChunk.choices[0]?.finish_reason;
                const reasoningText = extractReasoningFromDelta(delta);
                if (reasoningText) {
                    yield { type: "reasoning", text: reasoningText };
                }
                if (delta.content) {
                    let newText = delta.content;
                    if (newText.startsWith(fullContent)) {
                        newText = newText.substring(fullContent.length);
                    }
                    fullContent = delta.content;
                    if (newText) {
                        // Check for thinking blocks
                        if (newText.includes("<think>") || newText.includes("</think>")) {
                            // Simple parsing for thinking blocks
                            const parts = newText.split(/<\/?think>/g);
                            for (let i = 0; i < parts.length; i++) {
                                if (parts[i]) {
                                    if (i % 2 === 0) {
                                        // Outside thinking block
                                        yield {
                                            type: "text",
                                            text: parts[i],
                                        };
                                    }
                                    else {
                                        // Inside thinking block
                                        yield {
                                            type: "reasoning",
                                            text: parts[i],
                                        };
                                    }
                                }
                            }
                        }
                        else {
                            yield {
                                type: "text",
                                text: newText,
                            };
                        }
                    }
                }
                // Handle tool calls in stream - emit partial chunks for NativeToolCallParser
                if (delta.tool_calls) {
                    for (const toolCall of delta.tool_calls) {
                        if (toolCall.id) {
                            activeToolCallIds.add(toolCall.id);
                        }
                        yield {
                            type: "tool_call_partial",
                            index: toolCall.index,
                            id: toolCall.id,
                            name: toolCall.function?.name,
                            arguments: toolCall.function?.arguments,
                        };
                    }
                }
                // Process finish_reason to emit tool_call_end events
                if (finishReason === "tool_calls") {
                    for (const id of activeToolCallIds) {
                        yield { type: "tool_call_end", id };
                    }
                    activeToolCallIds.clear();
                }
                if (apiChunk.usage) {
                    yield {
                        type: "usage",
                        inputTokens: apiChunk.usage.prompt_tokens || 0,
                        outputTokens: apiChunk.usage.completion_tokens || 0,
                    };
                }
            }
            // The SDK's SSE iterator ends the iteration without throwing when its
            // controller aborts (openai/core/streaming.js: isAbortError -> return), so a
            // Stop mid-stream can leave the loop above having produced no error and no
            // usage chunk, and this generator would read as a completed turn. Re-check
            // the request-local signal before returning, as the LM Studio path does.
            if (requestController.signal.aborted) {
                throw createAbortError("Qwen Code");
            }
        }
        catch (error) {
            if (isRequestAborted(error, externalSignal)) {
                throw createAbortError("Qwen Code");
            }
            throw error;
        }
        finally {
            // Cancel the in-flight SDK request if the consumer stopped iterating
            // early (break or return): the external signal may never fire in that
            // case, and only the request-local signal reaches the SDK.
            requestController.abort();
            if (externalSignal) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }
    getModel() {
        const id = this.options.apiModelId ?? qwenCodeDefaultModelId;
        const info = qwenCodeModels[id] || qwenCodeModels[qwenCodeDefaultModelId];
        return { id, info };
    }
    async completePrompt(prompt, options) {
        // Fast-fail if the caller’s stop signal already fired before we started.
        throwIfAborted(options?.abortSignal);
        // Merge the external stop signal with an optional per-call timeout. A
        // timeoutMs <= 0 means "no explicit timeout" inside the util, so zero
        // never reaches the SDK as an explicit timeout.
        const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs);
        // CompletePromptOptions is not createMessage metadata (no taskId), so
        // the generic builder takes the merged signal via setOption instead of
        // setAbortSignal(metadata).
        const createOptions = new RequestConfigBuilder()
            .setOption("signal", requestSignal)
            .build();
        try {
            // A stop or timeout can land while the credential load or the token
            // refresh below is still in flight; race the auth wait against the
            // merged signal so the caller settles promptly instead of waiting for
            // credential I/O. The shared refresh keeps running — only this wait
            // is cut.
            await settleOnAbort(this.ensureAuthenticated(), requestSignal, "Qwen Code");
            const client = this.ensureClient();
            const model = this.getModel();
            const requestOptions = {
                model: model.id,
                messages: [{ role: "user", content: prompt }],
                max_completion_tokens: model.info.maxTokens,
            };
            // The retry reuses the captured request options, so it carries the same
            // merged signal — and the guard in callApiWithRetry refuses to retry
            // once this signal has aborted.
            const response = await this.callApiWithRetry(() => client.chat.completions.create(requestOptions, createOptions), requestSignal);
            return response.choices[0]?.message.content || "";
        }
        catch (error) {
            // A timeout is not a caller cancellation: surface the distinct
            // TimeoutError when the merged signal ended because its own timer
            // elapsed. The auth wait and the request both settle through here.
            if (isRequestAborted(error, requestSignal) && isTimeoutAbort(requestSignal)) {
                throw createTimeoutError("Qwen Code");
            }
            throw error;
        }
    }
}
//# sourceMappingURL=qwen-code.js.map