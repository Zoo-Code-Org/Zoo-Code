export class WebviewFocusTracker {
    lastFocusedWebview;
    trackedWebviews = new Set();
    getLastActiveProvider() {
        return this.lastFocusedWebview?.provider;
    }
    init(provider, view) {
        const trackedWebview = {
            provider,
            subscriptions: [],
            dispose: () => this.untrackWebview(trackedWebview),
        };
        this.trackedWebviews.add(trackedWebview);
        trackedWebview.subscriptions = [
            view.webview.onDidReceiveMessage((message) => this.handleMessage(trackedWebview, message)),
            view.onDidDispose(() => trackedWebview.dispose()),
        ];
        // An event source may dispose the view while its listeners are being registered.
        if (!this.trackedWebviews.has(trackedWebview)) {
            this.disposeSubscriptions(trackedWebview);
        }
        return trackedWebview;
    }
    dispose() {
        for (const trackedWebview of [...this.trackedWebviews]) {
            trackedWebview.dispose();
        }
        this.lastFocusedWebview = undefined;
    }
    handleMessage(trackedWebview, message) {
        if (message.type !== "webviewDidFocus" || !this.trackedWebviews.has(trackedWebview)) {
            return;
        }
        this.lastFocusedWebview = trackedWebview;
    }
    untrackWebview(trackedWebview) {
        if (!this.trackedWebviews.delete(trackedWebview)) {
            return;
        }
        if (this.lastFocusedWebview === trackedWebview) {
            this.lastFocusedWebview = undefined;
        }
        this.disposeSubscriptions(trackedWebview);
    }
    disposeSubscriptions(trackedWebview) {
        // Drain ownership before invoking callbacks, so failures and reentrant disposal cannot retry listeners.
        for (const subscription of trackedWebview.subscriptions.splice(0)) {
            try {
                subscription.dispose();
            }
            catch (error) {
                console.error("[WebviewFocusTracker] Failed to dispose webview subscription:", error);
            }
        }
    }
}
//# sourceMappingURL=WebviewFocusTracker.js.map