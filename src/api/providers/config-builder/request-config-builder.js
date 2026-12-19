import { mergeAbortSignalAndTimeout, mergeAbortSignals } from "../utils/abort-signal";
export class RequestConfigBuilder {
    options;
    constructor(defaultOptions) {
        if (!defaultOptions) {
            this.options = {};
            return;
        }
        const defined = Object.fromEntries(Object.entries(defaultOptions).filter(([, value]) => value !== undefined));
        // Own the headers object so later mutations of the caller's defaults do not leak in.
        if (defined.headers) {
            defined.headers = { ...defined.headers };
        }
        this.options = defined;
    }
    /**
     * Set the abort signal from metadata, replacing any previously configured
     * signal (including one created by addMergedSignal). Use addMergedSignal to
     * combine signals instead of overwriting them.
     *
     * @param metadata - Optional metadata containing an abortSignal
     * @returns this for chainable calls
     */
    setAbortSignal(metadata) {
        if (!metadata?.abortSignal) {
            return this;
        }
        this.options = { ...this.options, signal: metadata.abortSignal };
        return this;
    }
    /**
     * Add or merge custom headers.
     *
     * @param headers - Key-value pairs of header names and values
     * @returns this for chainable calls
     */
    addHeaders(headers) {
        if (!headers || Object.keys(headers).length === 0) {
            return this;
        }
        const existingHeaders = this.options.headers ?? {};
        this.options = { ...this.options, headers: { ...existingHeaders, ...headers } };
        return this;
    }
    /**
     * Merge an internal controller signal with an external metadata signal and optional timeout.
     *
     * Use this for providers that already maintain their own AbortController but also need
     * to honor the request-level abort signal from metadata and/or a timeout. The timeout is
     * created via the native AbortSignal.timeout() API, which self-manages its timer — no
     * manual cleanup is required.
     *
     * @param internalController - Provider-owned AbortController for the current request
     * @param metadata - Optional metadata containing an external abortSignal
     * @param timeoutMs - Optional positive timeout in milliseconds; <= 0 disables timeout
     * @returns this for chainable calls
     */
    addMergedSignal(internalController, metadata, timeoutMs) {
        const merged = mergeAbortSignalAndTimeout(metadata?.abortSignal, timeoutMs);
        const signal = mergeAbortSignals(internalController.signal, merged);
        this.options = { ...this.options, signal };
        return this;
    }
    /**
     * Set a single option by key (type-safe).
     *
     * @param key - Option key
     * @param value - Option value
     * @returns this for chainable calls
     */
    setOption(key, value) {
        if (value === undefined) {
            return this;
        }
        this.options = { ...this.options, [key]: value };
        return this;
    }
    /**
     * Get an option by key.
     *
     * @param key - Option key
     * @returns The option value or undefined if not set
     */
    getOption(key) {
        return this.options[key];
    }
    /**
     * Build the final configuration object.
     *
     * Copies the top-level options and the nested headers object, so mutating the
     * result does not change builder state. The abort signal is a live object and
     * is shared by reference on purpose. Other nested option values are not cloned.
     * Returns undefined if no options have been set.
     *
     * @returns A partial built configuration (only the options that were set) or
     * undefined if empty
     */
    build() {
        const keys = Object.keys(this.options);
        if (keys.length === 0) {
            return undefined;
        }
        const result = { ...this.options };
        if (result.headers) {
            result.headers = { ...result.headers };
        }
        return result;
    }
    /**
     * Factory method to quickly create and configure a builder from metadata.
     *
     * @param metadata - Optional metadata containing an abortSignal
     * @param extraOptions - Additional options to merge
     * @returns The built configuration or undefined if empty
     */
    static fromMetadata(metadata, extraOptions) {
        const builder = new RequestConfigBuilder(extraOptions);
        builder.setAbortSignal(metadata);
        return builder.build();
    }
}
//# sourceMappingURL=request-config-builder.js.map