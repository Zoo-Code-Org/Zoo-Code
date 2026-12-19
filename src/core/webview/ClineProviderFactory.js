import { openClineInNewTab } from "../../activate/registerCommands";
export class ClineProviderFactory {
    context;
    outputChannel;
    webviewFocusTracker;
    constructor(context, outputChannel, webviewFocusTracker) {
        this.context = context;
        this.outputChannel = outputChannel;
        this.webviewFocusTracker = webviewFocusTracker;
    }
    createInNewTab() {
        return openClineInNewTab({
            context: this.context,
            outputChannel: this.outputChannel,
            webviewFocusTracker: this.webviewFocusTracker,
        });
    }
}
//# sourceMappingURL=ClineProviderFactory.js.map