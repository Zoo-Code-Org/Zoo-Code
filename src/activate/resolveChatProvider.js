import { ClineProvider } from "../core/webview/ClineProvider";
export async function resolveChatProvider(webviewFocusTracker) {
    const provider = webviewFocusTracker.getLastActiveProvider();
    // Remember chat interaction across editor focus changes, but never target a hidden chat.
    return provider?.isViewVisible ? provider : ClineProvider.getInstance();
}
//# sourceMappingURL=resolveChatProvider.js.map