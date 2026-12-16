interface HMRHtmlOptions {
	localPort: string
	webviewCspSource: string
	nonce: string
	stylesUri: string
	codiconsUri: string
	imagesUri: string
	audioUri: string
	materialIconsUri: string
}

/** Build the development document separately so browser tests exercise its real CSP. */
export function getHMRHtml({
	localPort,
	webviewCspSource,
	nonce,
	stylesUri,
	codiconsUri,
	imagesUri,
	audioUri,
	materialIconsUri,
}: HMRHtmlOptions): string {
	const localServerUrl = `127.0.0.1:${localPort}`

	const file = "src/index.tsx"
	const scriptUri = `http://${localServerUrl}/${file}`

	const reactRefresh = /*html*/ `
		<script nonce="${nonce}" type="module">
			import RefreshRuntime from "http://127.0.0.1:${localPort}/@react-refresh"
			RefreshRuntime.injectIntoGlobalHook(window)
			window.$RefreshReg$ = () => {}
			window.$RefreshSig$ = () => (type) => type
			window.__vite_plugin_react_preamble_installed__ = true
		</script>
	`

	const csp = [
		"default-src 'none'",
		`font-src ${webviewCspSource} data:`,
		`style-src ${webviewCspSource} 'unsafe-inline' https://* http://${localServerUrl} http://0.0.0.0:${localPort}`,
		`img-src ${webviewCspSource} http://${localServerUrl} https://storage.googleapis.com https://img.clerk.com https://avatars.githubusercontent.com https://lh3.googleusercontent.com data:`,
		`media-src ${webviewCspSource}`,
		`script-src 'unsafe-eval' ${webviewCspSource} https://*.posthog.com http://${localServerUrl} http://0.0.0.0:${localPort} 'nonce-${nonce}'`,
		`connect-src ${webviewCspSource} https://* https://*.posthog.com ws://${localServerUrl} ws://0.0.0.0:${localPort} http://${localServerUrl} http://0.0.0.0:${localPort}`,
	]

	return /*html*/ `
		<!DOCTYPE html>
		<html lang="en">
			<head>
				<meta charset="utf-8">
				<meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=no">
				<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
				<link rel="stylesheet" type="text/css" href="${stylesUri}">
				<link href="${codiconsUri}" rel="stylesheet" />
				<script nonce="${nonce}">
					window.IMAGES_BASE_URI = "${imagesUri}"
					window.AUDIO_BASE_URI = "${audioUri}"
					window.MATERIAL_ICONS_BASE_URI = "${materialIconsUri}"
				</script>
				<title>Zoo Code</title>
			</head>
			<body>
				<div id="root"></div>
				${reactRefresh}
				<script type="module" src="${scriptUri}"></script>
			</body>
		</html>
	`
}
