import { BaseProvider } from "../base-provider";
import { expectNoLoneSurrogates } from "../../../test-utils/surrogates";
import { flushMacrotasks } from "../../../test-utils/timers";
import { getNativeTools } from "../../../core/prompts/tools/native-tools";
// Create a concrete implementation for testing
class TestProvider extends BaseProvider {
    createMessage(_systemPrompt, _messages) {
        throw new Error("Not implemented");
    }
    getModel() {
        return {
            id: "test-model",
            info: {
                maxTokens: 4096,
                contextWindow: 128000,
                supportsPromptCache: false,
            },
        };
    }
    // Expose protected method for testing
    testConvertToolSchemaForOpenAI(schema) {
        return this.convertToolSchemaForOpenAI(schema);
    }
    // Expose protected method for testing
    testConvertToolsForOpenAI(tools, strict) {
        return this.convertToolsForOpenAI(tools, strict);
    }
    // Expose protected method for testing
    testEnsureCatalogLoaded(load, signal) {
        return this.ensureCatalogLoaded(load, signal);
    }
}
describe("BaseProvider", () => {
    let provider;
    beforeEach(() => {
        provider = new TestProvider();
    });
    describe("convertToolSchemaForOpenAI", () => {
        it("should add additionalProperties: false to object schemas", () => {
            const schema = {
                type: "object",
                properties: {
                    name: { type: "string" },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.additionalProperties).toBe(false);
        });
        it("should add required array with all properties for strict mode", () => {
            const schema = {
                type: "object",
                properties: {
                    name: { type: "string" },
                    age: { type: "number" },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.required).toEqual(["name", "age"]);
        });
        it("should recursively add additionalProperties: false to nested objects", () => {
            const schema = {
                type: "object",
                properties: {
                    user: {
                        type: "object",
                        properties: {
                            name: { type: "string" },
                        },
                    },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.additionalProperties).toBe(false);
            expect(result.properties.user.additionalProperties).toBe(false);
        });
        it("should recursively add additionalProperties: false to array item objects", () => {
            const schema = {
                type: "object",
                properties: {
                    users: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                name: { type: "string" },
                            },
                        },
                    },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.additionalProperties).toBe(false);
            expect(result.properties.users.items.additionalProperties).toBe(false);
        });
        it("should handle deeply nested objects", () => {
            const schema = {
                type: "object",
                properties: {
                    level1: {
                        type: "object",
                        properties: {
                            level2: {
                                type: "object",
                                properties: {
                                    level3: {
                                        type: "object",
                                        properties: {
                                            value: { type: "string" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.additionalProperties).toBe(false);
            expect(result.properties.level1.additionalProperties).toBe(false);
            expect(result.properties.level1.properties.level2.additionalProperties).toBe(false);
            expect(result.properties.level1.properties.level2.properties.level3.additionalProperties).toBe(false);
        });
        it("should convert nullable types to non-nullable", () => {
            const schema = {
                type: "object",
                properties: {
                    name: { type: ["string", "null"] },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.properties.name.type).toBe("string");
        });
        it("should return non-object schemas unchanged", () => {
            const schema = { type: "string" };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result).toEqual(schema);
        });
        it("should return null/undefined unchanged", () => {
            expect(provider.testConvertToolSchemaForOpenAI(null)).toBeNull();
            expect(provider.testConvertToolSchemaForOpenAI(undefined)).toBeUndefined();
        });
        it("should handle empty properties object", () => {
            const schema = {
                type: "object",
                properties: {},
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.additionalProperties).toBe(false);
            expect(result.required).toEqual([]);
        });
    });
    it("leaves property entries that are not objects unchanged", () => {
        const schema = {
            type: "object",
            properties: {
                broken: null,
                list: ["string", "null"],
                note: "plain",
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        // The clone guard only normalises object entries, so a null entry, an
        // array-valued entry and a plain string entry are passed through as declared.
        expect(result.properties.broken).toBe(null);
        expect(result.properties.list).toEqual(["string", "null"]);
        expect(result.properties.note).toBe("plain");
    });
    it("keeps a nullable type with more than one non-null type as an array", () => {
        const schema = {
            type: "object",
            properties: {
                value: { type: ["string", "null", "number"] },
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        expect(result.properties.value.type).toEqual(["string", "number"]);
    });
    it("does not treat a plain property as an array of objects", () => {
        const schema = {
            type: "object",
            properties: {
                path: { type: "string" },
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        // Only array properties get an items conversion, so a plain property
        // keeps exactly the keys it declared.
        expect(Object.keys(result.properties.path)).toEqual(["type"]);
    });
    it("does not convert items on a non-array property that carries object items", () => {
        const schema = {
            type: "object",
            properties: {
                weird: {
                    type: "string",
                    items: { type: "object", properties: { a: { type: "string" } } },
                },
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        expect(result.properties.weird.items.additionalProperties).toBeUndefined();
    });
    it("leaves an array property without items unchanged", () => {
        const schema = {
            type: "object",
            properties: {
                tags: { type: "array" },
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        expect(Object.keys(result.properties.tags)).toEqual(["type"]);
    });
    it("leaves a property whose type is only null unchanged", () => {
        const schema = {
            type: "object",
            properties: {
                only: { type: "null" },
            },
        };
        const result = provider.testConvertToolSchemaForOpenAI(schema);
        // The nullable branch only handles array types; a bare null type is not a
        // list to filter.
        expect(result.properties.only.type).toBe("null");
    });
    describe("convertToolsForOpenAI", () => {
        it("should return undefined for undefined input", () => {
            const result = provider.testConvertToolsForOpenAI(undefined);
            expect(result).toBeUndefined();
        });
        it("should set strict: true for non-MCP tools", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.strict).toBe(true);
        });
        it("should set strict: false for MCP tools (mcp-- prefix)", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "mcp--github--get_me",
                        description: "Get current user",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.strict).toBe(false);
        });
        it("should apply schema conversion to non-MCP tools", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: {
                            type: "object",
                            properties: {
                                path: { type: "string" },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.parameters.additionalProperties).toBe(false);
            expect(result?.[0].function.parameters.required).toEqual(["path"]);
        });
        it("removes unsupported constraints from the reported follow-up schema", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "ask_followup_question",
                        description: "Ask a question",
                        parameters: {
                            type: "object",
                            properties: {
                                follow_up: {
                                    type: "array",
                                    description: "Required list of 2-4 suggested responses",
                                    items: { type: "object", properties: { text: { type: "string" } } },
                                    minItems: 1,
                                    maxItems: 4,
                                },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            const followUp = result?.[0].function.parameters.properties.follow_up;
            expect(result?.[0].function.strict).toBe(true);
            expect(followUp.minItems).toBe(1);
            expect(followUp.maxItems).toBeUndefined();
            expect(followUp.description).toBe('Required list of 2-4 suggested responses\n\nConstraints: {"maxItems":4}');
        });
        it("removes unsupported constraints recursively while keeping supported keywords", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "constraint_tool",
                        parameters: {
                            type: "object",
                            properties: {
                                count: { type: "number", minimum: 1, maximum: 9, multipleOf: 1 },
                                name: {
                                    type: "string",
                                    minLength: 1,
                                    maxLength: 5,
                                    pattern: "^a",
                                    format: "email",
                                },
                                unsupportedFormat: { type: "string", format: "phone" },
                                list: {
                                    type: "array",
                                    items: { type: "integer", exclusiveMinimum: 0 },
                                    minItems: 2,
                                    uniqueItems: true,
                                    contains: { type: "integer", minimum: 1 },
                                },
                                choice: { anyOf: [{ type: "string", maxLength: 3 }, { type: "null" }] },
                            },
                            $defs: { bounded: { type: "integer", maximum: 3 } },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            const parameters = result?.[0].function.parameters;
            expect(parameters.properties.count).toEqual({
                type: "number",
                description: 'Constraints: {"minimum":1,"maximum":9,"multipleOf":1}',
            });
            expect(parameters.properties.name).toMatchObject({ type: "string", pattern: "^a", format: "email" });
            expect(parameters.properties.unsupportedFormat.format).toBeUndefined();
            expect(parameters.properties.list.minItems).toBeUndefined();
            expect(parameters.properties.list.uniqueItems).toBeUndefined();
            expect(parameters.properties.list.contains).toBeUndefined();
            expect(parameters.properties.list.items.exclusiveMinimum).toBeUndefined();
            expect(parameters.properties.choice.anyOf[0].maxLength).toBeUndefined();
            expect(parameters.$defs.bounded.maximum).toBeUndefined();
        });
        it.each([0, 1])("keeps supported minItems value %s", (minItems) => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "list_tool",
                        parameters: {
                            type: "object",
                            properties: { values: { type: "array", items: { type: "string" }, minItems } },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.parameters.properties.values.minItems).toBe(minItems);
        });
        it("processes tuple items and nested schema keywords", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "nested_schema_tool",
                        parameters: {
                            type: "object",
                            properties: {
                                values: {
                                    type: "array",
                                    items: [
                                        { type: "string", maxLength: 2 },
                                        { type: "integer", minimum: 0 },
                                    ],
                                },
                            },
                            additionalProperties: { type: "string", minLength: 1 },
                            not: { type: "number", maximum: 10 },
                            if: { type: "number", minimum: 1 },
                            then: { type: "string", maxLength: 5 },
                            else: { type: "string", minLength: 2 },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            const parameters = result?.[0].function.parameters;
            expect(parameters.properties.values.items[0].maxLength).toBeUndefined();
            expect(parameters.properties.values.items[1].minimum).toBeUndefined();
            expect(parameters.additionalProperties).toBe(false);
            expect(parameters.not.maximum).toBeUndefined();
            expect(parameters.if.minimum).toBeUndefined();
            expect(parameters.then.maxLength).toBeUndefined();
            expect(parameters.else.minLength).toBeUndefined();
        });
        it("replaces additionalProperties values other than false in nested schemas", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "composed_object_tool",
                        parameters: {
                            type: "object",
                            properties: {
                                options: {
                                    anyOf: [
                                        { type: "object", properties: {}, additionalProperties: true },
                                        { type: "object", properties: {}, additionalProperties: { type: "string" } },
                                    ],
                                },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            const variants = result?.[0].function.parameters.properties.options.anyOf;
            expect(variants[0].additionalProperties).toBe(false);
            expect(variants[1].additionalProperties).toBe(false);
            expect(variants[0].description).toBe('Constraints: {"additionalProperties":true}');
            expect(variants[1].description).toBe('Constraints: {"additionalProperties":{"type":"string"}}');
        });
        it("keeps properties whose names match unsupported keywords", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "keyword_property_tool",
                        parameters: {
                            type: "object",
                            properties: {
                                maxItems: { type: "integer" },
                                minimum: { type: "number" },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.parameters.properties).toHaveProperty("maxItems");
            expect(result?.[0].function.parameters.properties).toHaveProperty("minimum");
        });
        it("normalizes nullable object properties before stripping constraints", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "nullable_object_tool",
                        parameters: {
                            type: "object",
                            properties: {
                                options: {
                                    type: ["object", "null"],
                                    properties: { limit: { type: "integer", minimum: 1 } },
                                },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            const options = result?.[0].function.parameters.properties.options;
            expect(options.type).toBe("object");
            expect(options.required).toEqual(["limit"]);
            expect(options.additionalProperties).toBe(false);
            expect(options.properties.limit.minimum).toBeUndefined();
        });
        it("should not apply schema conversion to MCP tools in base-provider", () => {
            // Note: In base-provider, MCP tools are passed through unchanged
            // The openai-native provider has its own handling for MCP tools
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "mcp--github--get_me",
                        description: "Get current user",
                        parameters: {
                            type: "object",
                            properties: {
                                token: { type: "string", maxLength: 20 },
                            },
                            maxItems: 4,
                            required: ["token"],
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            // MCP tools pass through original parameters in base-provider
            expect(result?.[0].function.parameters.additionalProperties).toBeUndefined();
            expect(result?.[0].function.parameters.maxItems).toBe(4);
            expect(result?.[0].function.parameters.properties.token.maxLength).toBe(20);
        });
        it("should sanitize lone UTF-16 surrogates in name, description, and parameters (#461)", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "bad\uD800end",
                        parameters: {
                            type: "object",
                            properties: {
                                path: { type: "string", description: "bad\uDC00end" },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.description).toBe("bad\uFFFDend");
            expect(result?.[0].function.parameters.properties.path.description).toBe("bad\uFFFDend");
            // Inspect the raw values: JSON.stringify escapes lone surrogates as \udXXX text,
            // so a regex over the serialized body can never fail. See expectNoLoneSurrogates.
            expectNoLoneSurrogates(result);
        });
        it("should sanitize lone UTF-16 surrogates in nested MCP tool parameters (#461)", () => {
            const lone = "bad\uD800end";
            const sanitized = "bad\uFFFDend";
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "mcp__srv__tool",
                        description: "Run an MCP tool",
                        parameters: {
                            type: "object",
                            properties: {
                                path: { type: "string" },
                                nested: {
                                    type: "object",
                                    properties: {
                                        list: { type: "string", description: lone },
                                    },
                                },
                            },
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            // MCP tools keep their original schema (no strict-mode conversion) ...
            expect(result?.[0].function.strict).toBe(false);
            expect(result?.[0].function.parameters.additionalProperties).toBeUndefined();
            // ... but strings nested in the parameters are still sanitized.
            expect(result?.[0].function.parameters.properties.nested.properties.list.description).toBe(sanitized);
            expectNoLoneSurrogates(result);
        });
        it("should sanitize lone UTF-16 surrogates in tool names (#461)", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "read\uD800file",
                        description: "Read a file",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0].function.name).toBe("read\uFFFDfile");
        });
        it("should set strict: false and preserve declared schema when strict is disabled", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: {
                            type: "object",
                            properties: {
                                path: { type: "string" },
                                offset: { type: "integer", minimum: 1 },
                            },
                            required: ["path"],
                            maxItems: 4,
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools, false);
            expect(result?.[0].function.strict).toBe(false);
            // Declared schema preserved: original required array, no additionalProperties coercion
            expect(result?.[0].function.parameters).toEqual(tools[0].function.parameters);
        });
        it("should not mutate caller-owned schemas during strict normalization", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "nullable_tool",
                        description: "Tool with a nullable property",
                        parameters: {
                            type: "object",
                            properties: {
                                path: { type: ["string", "null"], maxLength: 20 },
                            },
                            required: ["path"],
                        },
                    },
                },
            ];
            const strictResult = provider.testConvertToolsForOpenAI(tools, true);
            expect(strictResult?.[0].function.parameters.properties.path.type).toBe("string");
            expect(strictResult?.[0].function.parameters.properties.path.maxLength).toBeUndefined();
            // Caller-owned schema is untouched, so a later non-strict request
            // can still send the original nullable type.
            expect(tools[0].function.parameters.properties.path.type).toEqual(["string", "null"]);
            expect(tools[0].function.parameters.properties.path.maxLength).toBe(20);
            const nonStrictResult = provider.testConvertToolsForOpenAI(tools, false);
            expect(nonStrictResult?.[0].function.parameters).toEqual(tools[0].function.parameters);
        });
        it("should still set strict: false for MCP tools when strict is disabled", () => {
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "mcp--github--get_me",
                        description: "Get current user",
                        parameters: {
                            type: "object",
                            properties: {
                                token: { type: "string" },
                            },
                            required: ["token"],
                        },
                    },
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools, false);
            expect(result?.[0].function.strict).toBe(false);
            expect(result?.[0].function.parameters).toEqual(tools[0].function.parameters);
        });
        it("should preserve non-function tools unchanged", () => {
            const tools = [
                {
                    type: "other_type",
                    data: "some data",
                },
            ];
            const result = provider.testConvertToolsForOpenAI(tools);
            expect(result?.[0]).toEqual(tools[0]);
        });
    });
    describe("ensureCatalogLoaded", () => {
        it("loads once and memoizes a successful load", async () => {
            const load = vi.fn().mockResolvedValue(undefined);
            await provider.testEnsureCatalogLoaded(load);
            await provider.testEnsureCatalogLoaded(load);
            expect(load).toHaveBeenCalledTimes(1);
        });
        it("single-flights concurrent callers", async () => {
            let resolveLoad = () => { };
            const load = vi.fn(() => new Promise((resolve) => {
                resolveLoad = resolve;
            }));
            const first = provider.testEnsureCatalogLoaded(load);
            const second = provider.testEnsureCatalogLoaded(load);
            expect(load).toHaveBeenCalledTimes(1);
            resolveLoad();
            await Promise.all([first, second]);
        });
        it("retries after a failed load", async () => {
            const load = vi.fn().mockRejectedValueOnce(new Error("catalog unavailable")).mockResolvedValue(undefined);
            await expect(provider.testEnsureCatalogLoaded(load)).rejects.toThrow("catalog unavailable");
            await expect(provider.testEnsureCatalogLoaded(load)).resolves.toBeUndefined();
            expect(load).toHaveBeenCalledTimes(2);
        });
        it("rejects a pre-aborted caller without starting a load", async () => {
            const controller = new AbortController();
            controller.abort(new Error("caller gave up"));
            const load = vi.fn().mockResolvedValue(undefined);
            await expect(provider.testEnsureCatalogLoaded(load, controller.signal)).rejects.toThrow("caller gave up");
            expect(load).not.toHaveBeenCalled();
        });
        it("detaches only the aborted waiter while the shared load still settles", async () => {
            let resolveLoad = () => { };
            const load = vi.fn(() => new Promise((resolve) => {
                resolveLoad = resolve;
            }));
            const controller = new AbortController();
            const wait = provider.testEnsureCatalogLoaded(load, controller.signal);
            controller.abort(new Error("caller gave up"));
            await expect(wait).rejects.toThrow("caller gave up");
            resolveLoad();
            await flushMacrotasks();
            // The shared load completed, so a later caller is a memoized no-op.
            await expect(provider.testEnsureCatalogLoaded(load)).resolves.toBeUndefined();
            expect(load).toHaveBeenCalledTimes(1);
        });
        it("does not forward the caller signal to the shared load", async () => {
            const controller = new AbortController();
            const load = vi.fn().mockResolvedValue(undefined);
            await provider.testEnsureCatalogLoaded(load, controller.signal);
            expect(load).toHaveBeenCalledWith();
        });
        it("propagates a shared-load failure to a signal-carrying waiter", async () => {
            const controller = new AbortController();
            const load = vi.fn().mockRejectedValueOnce(new Error("catalog unavailable")).mockResolvedValue(undefined);
            // The waiter is watching a signal that never aborts, so the rejection can
            // only come from the shared fetch failing -- the branch that must reject
            // the waiter rather than hang until the caller's signal fires.
            await expect(provider.testEnsureCatalogLoaded(load, controller.signal)).rejects.toThrow("catalog unavailable");
            // The failed load cleared the shared promise, so the next caller retries.
            await expect(provider.testEnsureCatalogLoaded(load)).resolves.toBeUndefined();
            expect(load).toHaveBeenCalledTimes(2);
        });
        it("removes the exact abort listener it registered after a successful load", async () => {
            const controller = new AbortController();
            const addListener = vi.spyOn(controller.signal, "addEventListener");
            const removeListener = vi.spyOn(controller.signal, "removeEventListener");
            const load = vi.fn().mockResolvedValue(undefined);
            await provider.testEnsureCatalogLoaded(load, controller.signal);
            // A long-lived signal must not accumulate listeners: the removal has to
            // target the same function reference that was registered.
            expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
            const registered = addListener.mock.calls[0]?.[1];
            expect(removeListener).toHaveBeenCalledWith("abort", registered);
            expect(removeListener).toHaveBeenCalledTimes(1);
        });
        it("removes the exact abort listener it registered after a rejected load", async () => {
            const controller = new AbortController();
            const addListener = vi.spyOn(controller.signal, "addEventListener");
            const removeListener = vi.spyOn(controller.signal, "removeEventListener");
            const load = vi.fn().mockRejectedValueOnce(new Error("catalog unavailable"));
            await expect(provider.testEnsureCatalogLoaded(load, controller.signal)).rejects.toThrow("catalog unavailable");
            expect(addListener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
            const registered = addListener.mock.calls[0]?.[1];
            expect(removeListener).toHaveBeenCalledWith("abort", registered);
            expect(removeListener).toHaveBeenCalledTimes(1);
        });
        it("does not memoize a load that reports an empty catalog", async () => {
            const load = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
            await provider.testEnsureCatalogLoaded(load);
            // The empty result must stay retryable, so the next caller loads again.
            await provider.testEnsureCatalogLoaded(load);
            expect(load).toHaveBeenCalledTimes(2);
            // The second load produced a catalog, so it is memoized.
            await provider.testEnsureCatalogLoaded(load);
            expect(load).toHaveBeenCalledTimes(2);
        });
        it("memoizes a load that returns true or void", async () => {
            const returningTrue = vi.fn().mockResolvedValue(true);
            await provider.testEnsureCatalogLoaded(returningTrue);
            await provider.testEnsureCatalogLoaded(returningTrue);
            expect(returningTrue).toHaveBeenCalledTimes(1);
            const other = new TestProvider();
            const returningVoid = vi.fn().mockResolvedValue(undefined);
            await other.testEnsureCatalogLoaded(returningVoid);
            await other.testEnsureCatalogLoaded(returningVoid);
            expect(returningVoid).toHaveBeenCalledTimes(1);
        });
    });
    describe("nullable enum handling for OpenAI strict tool schemas", () => {
        it("strips null from enum when converting nullable string types to non-nullable", () => {
            const schema = {
                type: "object",
                properties: {
                    severity: {
                        type: ["string", "null"],
                        enum: ["error", "warning", null],
                    },
                    tasks: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                access: {
                                    type: ["string", "null"],
                                    enum: ["read_only", "write", null],
                                },
                            },
                        },
                    },
                },
            };
            const result = provider.testConvertToolSchemaForOpenAI(schema);
            expect(result.properties.severity).toEqual({
                type: "string",
                enum: ["error", "warning"],
            });
            expect(result.properties.tasks.items.properties.access).toEqual({
                type: "string",
                enum: ["read_only", "write"],
            });
        });
        it("produces no null enum values alongside non-null types across all built-in native tools", () => {
            const converted = provider.testConvertToolsForOpenAI(getNativeTools({ mcpLoad: true, supportsImages: true }));
            expect(converted?.length).toBeGreaterThan(0);
            const checkNoNullEnums = (node, path) => {
                if (!node || typeof node !== "object")
                    return;
                const record = node;
                if (Array.isArray(record.enum) && record.type && record.type !== "null") {
                    expect(record.enum, `Null left in enum at ${path}`).not.toContain(null);
                }
                if (record.properties && typeof record.properties === "object") {
                    for (const [k, v] of Object.entries(record.properties)) {
                        checkNoNullEnums(v, `${path}.properties.${k}`);
                    }
                }
                if (record.items) {
                    checkNoNullEnums(record.items, `${path}.items`);
                }
            };
            for (const tool of converted ?? []) {
                checkNoNullEnums(tool.function.parameters, tool.function.name);
            }
        });
    });
});
//# sourceMappingURL=base-provider.spec.js.map