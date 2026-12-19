import * as vscode from "vscode";
import { githubCopilotLanguageModel, vscodeLlmBaselineModelInfo } from "@roo-code/types";
import { CONTEXT_WINDOW_EXCEEDED_STATUS } from "../../core/context/context-management/context-error-handling";
import { convertToVsCodeLmMessages } from "../transform/vscode-lm-format";
import { VSCODE_LM_STATIC_BLACKLIST, VsCodeLmHandler, containsImageBlock } from "./vscode-lm";
import { getVsCodeLmModelInfo } from "./vscode-lm-capabilities";
/**
 * GitHub Copilot as an API provider.
 *
 * Copilot's models are contributed to VS Code by the Copilot extension, so requests still travel
 * through the VS Code Language Model API. What differs from the generic provider is that the models
 * are never interchangeable with a stub, their capabilities are reported by the host, and a request
 * that exceeds a model's window must fail in a way Zoo can recover from by condensing.
 */
export class GitHubCopilotHandler extends VsCodeLmHandler {
    constructor(options) {
        super({
            ...options,
            vsCodeLmModelSelector: { ...options.vsCodeLmModelSelector, vendor: githubCopilotLanguageModel.vendor },
        });
    }
    createFallbackClient() {
        throw new Error("No matching GitHub Copilot model is available. Sign in to GitHub and enable the model in Copilot Chat.");
    }
    deriveModelInfo(client) {
        return getVsCodeLmModelInfo(client);
    }
    getFallbackModelInfo() {
        return vscodeLlmBaselineModelInfo;
    }
    getCompletionRequestOptions(client) {
        return {
            justification: `Zoo Code would like to use '${client.name}' from '${client.vendor}', Click 'Allow' to proceed.`,
        };
    }
    supportsImageInput(info) {
        return info.supportsImages === true;
    }
    prepareMessageForCounting(message) {
        // Image parts only count when the message reaches the counter intact.
        return message;
    }
    assertRequestSupported(messages, info) {
        if (!info.supportsImages && messages.some((message) => containsImageBlock(message.content))) {
            throw new Error("The selected Copilot model does not report image input support. Select a model that supports images, or remove the image.");
        }
    }
    assertWithinContextWindow(inputTokens, info) {
        if (inputTokens > info.contextWindow) {
            // No cleanup here: the request that called this releases its own cancellation
            // source when the error reaches it, without touching any newer request.
            throw Object.assign(new Error("The request exceeds the selected Copilot model's input context window. Condense the conversation or start a new task."), { status: CONTEXT_WINDOW_EXCEEDED_STATUS });
        }
    }
    /** Copilot reports each model's usable input window, so the live value is authoritative. */
    getCondenseContextWindow() {
        return this.getModel().info.contextWindow;
    }
    async countTokens(content) {
        await this.getClient();
        const info = this.getModel().info;
        const messages = convertToVsCodeLmMessages([{ role: "user", content }], this.supportsImageInput(info));
        return this.calculateTotalInputTokens(messages);
    }
}
// Sign-in -----------------------------------------------------------------------------------------
function getGitHubSession(options) {
    const { authProviderId, authScopeSets } = githubCopilotLanguageModel;
    return authScopeSets.reduce(async (found, scopes) => (await found) ?? vscode.authentication.getSession(authProviderId, scopes, options), Promise.resolve(undefined));
}
/**
 * Lists the Copilot models the host currently offers, with the capabilities it reports for each. A
 * failure reaches the caller rather than becoming an empty list: "no models" and "could not ask" call
 * for different handling.
 */
export async function getGitHubCopilotModels() {
    const models = (await vscode.lm.selectChatModels(githubCopilotLanguageModel.selector)) || [];
    return models
        .filter((model) => !VSCODE_LM_STATIC_BLACKLIST.includes(model.id))
        .map((model) => ({
        id: model.id,
        vendor: model.vendor,
        family: model.family,
        version: model.version,
        name: model.name,
        maxInputTokens: model.maxInputTokens,
        modelInfo: getVsCodeLmModelInfo(model),
    }));
}
// Keyed by whether a fresh session was requested, so a Reconnect is never answered by a plain sign-in.
const signInsInFlight = new Map();
/**
 * Signs in to GitHub and lists the Copilot models that become available. Concurrent calls with the
 * same `forceNewSession` share one attempt, so a double click cannot open two sign-in prompts.
 *
 * Authenticating does not prove a Copilot entitlement: an account without one signs in successfully
 * and simply sees no models, which callers must present as such.
 */
export function connectGitHubCopilot(onAuthenticated, forceNewSession = false) {
    const pending = signInsInFlight.get(forceNewSession);
    if (pending)
        return pending;
    const attempt = (async () => {
        try {
            const { authProviderId, authScopeSets, chatExtensionId } = githubCopilotLanguageModel;
            const session = await vscode.authentication.getSession(authProviderId, authScopeSets[0], forceNewSession ? { forceNewSession: true, clearSessionPreference: true } : { createIfNone: true });
            if (!session)
                throw new Error("GitHub sign-in did not complete. Please try again.");
            await onAuthenticated?.(session.account.label);
            await vscode.extensions.getExtension(chatExtensionId)?.activate();
            return { account: session.account.label, models: await getGitHubCopilotModels() };
        }
        finally {
            signInsInFlight.delete(forceNewSession);
        }
    })();
    signInsInFlight.set(forceNewSession, attempt);
    return attempt;
}
/**
 * The signed-in account, or undefined when there is none. A failed lookup throws rather than reading
 * as "signed out", so callers keep the last known account instead of clearing it on a transient error.
 */
export async function getGitHubCopilotAccount() {
    return (await getGitHubSession({ silent: true }))?.account.label;
}
/**
 * Opens VS Code's own account management, where the user can sign out. VS Code exposes no API to
 * sign out on an extension's behalf, so Zoo defers to the host's UI instead of reaching for internals.
 */
export function openGitHubAccountManagement() {
    return vscode.commands.executeCommand(githubCopilotLanguageModel.manageAccountsCommandId);
}
//# sourceMappingURL=github-copilot.js.map