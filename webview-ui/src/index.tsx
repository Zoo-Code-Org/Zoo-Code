import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import App from "./App"
import { MarkdownPreviewApp, type MarkdownPreviewPayload } from "./components/preview/MarkdownPreviewApp"
import "../node_modules/@vscode/codicons/dist/codicon.css"

import { getHighlighter } from "./utils/highlighter"
import { installWebviewDiagnostics } from "./utils/diagnostics"

installWebviewDiagnostics()

// Initialize Shiki early to hide initialization latency (async)
getHighlighter().catch((error: Error) => console.error("Failed to initialize Shiki highlighter:", error))

const previewPayload = (window as Window & { ZOO_MARKDOWN_PREVIEW?: MarkdownPreviewPayload }).ZOO_MARKDOWN_PREVIEW

createRoot(document.getElementById("root")!).render(
	<StrictMode>{previewPayload ? <MarkdownPreviewApp initialData={previewPayload} /> : <App />}</StrictMode>,
)
