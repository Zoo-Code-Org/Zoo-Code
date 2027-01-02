<p align="center">
          <a href="https://marketplace.visualstudio.com/items?itemName=ZooCodeOrganization.zoo-code"><img src="https://img.shields.io/badge/VS_Code_Marketplace-007ACC?style=flat&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
          <a href="https://x.com/ZooCodeDev"><img src="https://img.shields.io/badge/ZooCode-000000?style=flat&logo=x&logoColor=white" alt="X"></a>
          <a href="https://discord.gg/VxfP4Vx3gX"><img src="https://img.shields.io/badge/Join%20Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Join Discord"></a>
          <a href="https://www.reddit.com/r/ZooCode/"><img src="https://img.shields.io/badge/Join%20r%2FZooCode-FF4500?style=flat&logo=reddit&logoColor=white" alt="Join r/ZooCode"></a>
          <a href="https://github.com/Zoo-Code-Org/Zoo-Code/issues"><img src="https://img.shields.io/badge/GitHub-Issues-181717?style=flat&logo=github&logoColor=white" alt="GitHub Issues"></a>
        </p>
        <p align="center">
          <em>快速取得協助 → <a href="https://discord.gg/VxfP4Vx3gX">加入 Discord</a> • 比較喜歡非同步？→ <a href="https://www.reddit.com/r/ZooCode/">加入 r/ZooCode</a></em>
        </p>

        # Zoo Code

        > 您的 AI 驅動開發團隊，就在您的編輯器中

        ## 我們是 Zoo Code

> 在 Roo 團隊停止 Roo Code 的積極開發、轉而專注於 [Roomote](https://roomote.dev/)
> 之後，Zoo Code 將繼續開發這個專案。感謝 Roo 團隊所建立的一切。
>
> 核心團隊由先前曾為 Roo 做出貢獻、並且非常在乎這個外掛的開發者所組成。
> 我們會持續更新模型、修正 bug，並推出新功能，也計劃仔細傾聽讓這個外掛
> 如此特別的社群。歡迎加入我們，一起在
> [Discord](https://discord.gg/VxfP4Vx3gX)、
> [Reddit](https://www.reddit.com/r/ZooCode)，或是
> [建立 PR 或 issue](https://github.com/Zoo-Code-Org/Zoo-Code)。
>
> _-Zoo Code Team_

## 從 Roo Code 遷移到 Zoo Code

你可以在 [Roo→Zoo 遷移指南](https://docs.zoocode.dev/roo-to-zoo-migration) 中找到從 Roo Code 遷移到 Zoo Code 的快速說明。我們希望在大家轉移過程中盡可能提供協助，這也是我們設立 [Reddit](https://www.reddit.com/r/ZooCode) 和 [Discord](https://discord.gg/VxfP4Vx3gX) 社群的原因。如果你遇到問題或有任何疑問，歡迎加入後直接提問。

## Zoo Code 在 Roo Code 之後新增的功能

Zoo Code 以 Roo Code 建立的基礎持續擴充，新增了：

- **Semble 程式碼庫智慧** — 快速、隨選的語意程式碼搜尋，可自動設定，無需另外執行索引工作流程。
- **更強大的 Orchestrator 工作流程** — 更安全的工作委派、平行工作協調、可靠的父子工作復原，以及更完善的子工作與供應商設定檔隔離。
- **透過 Destructive Command Guard (DCG) 延長自主執行時間** — 自動封鎖危險命令，同時讓可信任的工作繼續執行，不必反覆核准。
- **最新模型** — 持續支援新的 Claude、GPT、Gemini、Kimi、GLM、Grok、MiniMax 及其他模型系列。
- **更多連線方式** — 新增並擴充 Zoo Gateway、Moonshot、Kimi Code、Kenari、Friendli、OpenCode Go 等眾多供應商。
- **更可靠的終端機與編輯工作流程** — 修正終端機過早完成、工作狀態競爭、上下文管理、差異更新編輯和供應商專用工具使用等問題。
- **更完整的工作區控制** — 支援規則管理、依模式限制 MCP、多根工作區路徑控制、模型推理選項，以及完成後的變更檢閱操作。

## Zoo Code v3.106.0 新功能

- 🤖 新模型：Claude Opus 5.6 與 Sonnet 5.6 現已登上 Amazon Bedrock 與 Vertex AI，OpenAI Native 新增 GPT-6 Cyber，Kimi K3.1 Pro 與 K3.2 Flash，MiMo V2.6 採用 Qwen coder-model 預設模型，OpenCode Go 目錄新增 17 個模型，Mistral 5 預覽版兩款，以及 GLM-5.3-FlashX-Legal。
- 🎛️ Zoo Pass：一份月度方案，無限使用其中包含的模型。使用 Zoo Code 登入即可開始。取消任務現在會停止其請求，Zoo Pass 一次只執行一個請求，您儲存的模型保持選取。 https://www.zoocode.dev/dashboard/zoo-pass
- 🧩 本版本還包含：Zoo Code 會向模型顯示所有開啟的 workspace 根目錄，停止後立即新增任務會保留空白聊天，Zoo Pass 服務會對排隊的請求進行排序。
- 🛡️ 安全與如實的錯誤提示：任務儲存、apply_patch、程式碼索引、專案規則和符號連結 workspace 可抵禦路徑逃逸，XLSX 格式化保持在限定範圍內，內嵌 Vertex 憑證僅限服務帳戶，內容過濾停止會顯示原因，遙測嚴格需要選擇加入。

## Zoo Code 能為您做什麼？

- 從自然語言描述生成程式碼
- 使用模式進行調整：程式碼、架構師、詢問、偵錯和自訂模式
- 重構和偵錯現有程式碼
- 編寫和更新文件
- 回答關於您程式碼庫的問題
- 自動化重複性任務
- 使用 MCP 伺服器

## 模式

Zoo Code 會配合您的工作方式，而非要您配合它：

- 程式碼模式：日常開發、編輯和檔案操作
- 架構師模式：規劃系統、規格和遷移
- 詢問模式：快速回答、解釋和文件
- 偵錯模式：追蹤問題、新增日誌、鎖定根本原因
- 自訂模式：為您的團隊或工作流程建置專門的模式

更多資訊：[使用模式](https://docs.zoocode.dev/basic-usage/using-modes) • [自訂模式](https://docs.zoocode.dev/advanced-usage/custom-modes)

## 資源

- **[文件](https://docs.zoocode.dev):** 安裝、設定和掌握 Zoo Code 的官方指南。
- **[Discord 伺服器](https://discord.gg/VxfP4Vx3gX):** 加入社群以獲得即時協助和討論。
- **[Reddit 社群](https://www.reddit.com/r/ZooCode):** 分享您的經驗，看看其他人正在建立什麼。
- **[GitHub Issues](https://github.com/Zoo-Code-Org/Zoo-Code/issues):** 回報問題並追蹤開發進度。
- **[功能請求](https://github.com/Zoo-Code-Org/Zoo-Code/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop):** 有想法嗎？與開發人員分享。

---

## 本機設定與開發

1. **複製**儲存庫：

```sh
git clone https://github.com/Zoo-Code-Org/Zoo-Code.git
```

2. **安裝相依套件**:

```sh
pnpm install
```

3. **執行擴充功能**:

有幾種方法可以執行 Zoo Code 擴充功能：

### 開發模式（F5）

若要進行開發，請使用 VSCode 的內建偵錯功能：

在 VSCode 中按 `F5`（或前往 **執行** → **開始偵錯**）。這將在執行 Zoo Code 擴充功能的新 VSCode 視窗中開啟。

- webview 建置完成後，執行 **Developer: Reload Webviews** 以查看變更。
- 對核心擴充功能的變更也將自動熱重載。

### 自動化 VSIX 安裝

要將擴充功能建置為 VSIX 套件並直接安裝到 VSCode 中：

```sh
pnpm install:vsix [-y] [--editor=<command>]
```

此命令將：

- 詢問要使用的編輯器命令（code/cursor/code-insiders） - 預設為“code”
- 解除安裝任何現有版本的擴充功能。
- 建置最新的 VSIX 套件。
- 安裝新建置的 VSIX。
- 提示您重新啟動 VS Code 以使變更生效。

選項：

- `-y`: 跳過所有確認提示並使用預設值
- `--editor=<command>`: 指定編輯器命令（例如 `--editor=cursor` 或 `--editor=code-insiders`）

### 手動 VSIX 安裝

如果您希望手動安裝 VSIX 套件：

1.  首先，建置 VSIX 套件：
    ```sh
    pnpm vsix
    ```
2.  將在 `bin/` 目錄中產生一個 `.vsix` 檔案（例如 `bin/zoo-code-<version>.vsix`）。
3.  使用 VSCode CLI 手動安裝：
    ```sh
    code --install-extension bin/zoo-code-<version>.vsix
    ```

---

我們使用 [changesets](https://github.com/changesets/changesets) 進行版本控制和發布。有關發行說明，請查看我們的 `CHANGELOG.md`。

---

## 免責聲明

**請注意**，Zoo Code **不**對與 Zoo Code 相關的任何程式碼、模型或其他工具、任何相關的第三方工具或任何由此產生的輸出作出任何陳述或保證。您承擔使用任何此類工具或輸出的**所有風險**；此類工具均按**「原樣」**和**「可用」**的基礎提供。此類風險可能包括但不限於智慧財產權侵權、網路漏洞或攻擊、偏見、不準確、錯誤、缺陷、病毒、停機、財產損失或損害和/或人身傷害。您對自己使用任何此類工具或輸出負全部責任（包括但不限於其合法性、適當性和結果）。

---

## 貢獻

我們歡迎社群貢獻！請從閱讀我們的 [CONTRIBUTING.md](CONTRIBUTING.md) 開始。

---

## 授權

[Apache 2.0 © 2025 Zoo Code Org](../../LICENSE)

---

**盡情享受 Zoo Code！** 不論你是讓它保持短牽繩控制，還是讓它自主行動，我們都迫不及待想看看你會打造出什麼。如果你有問題或功能想法，請開一個 [issue](https://github.com/Zoo-Code-Org/Zoo-Code/issues) 或發起一個 [discussion](https://github.com/Zoo-Code-Org/Zoo-Code/discussions)。祝你寫程式愉快！
