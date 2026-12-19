/** Notifies the webview that Zoo Gateway credentials are available for model discovery. */
export function postZooGatewayCredentialsReady(postMessage) {
    postMessage({ type: "zooGatewayCredentialsReady" });
}
//# sourceMappingURL=zoo-gateway-credentials-sync.js.map