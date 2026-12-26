# Arduino IDE Copilot Chat

[![License: MIT](https://img.shields.io/badge/License-MIT-teal.svg)](LICENSE.txt)
[![Arduino IDE 2.x](https://img.shields.io/badge/Arduino%20IDE-2.x%20(Theia)-00979C.svg)](https://www.arduino.cc/en/software)
[![GitHub Copilot](https://img.shields.io/badge/GitHub-Copilot%20Enabled-orange.svg)](https://github.com/features/copilot)

An autonomous AI peer programming and chat extension for **Arduino IDE 2.x**, powered by GitHub Copilot and customized specifically for embedded systems, microcontrollers, and physical computing.

---

## Why Arduino Copilot Chat?

Arduino IDE 2.x is built on Eclipse Theia and Electron. Because Theia implements a subset of Visual Studio Code's extension APIs, the official GitHub Copilot Chat extension fails to activate due to missing runtime services (`PowerStateLogger`, `TelemetryLogger`, `TerminalBufferListener`, `TabsAndEditorsService`, etc.).

**Arduino IDE Copilot Chat** provides full compatibility shims for Theia while augmenting Copilot with deep, hardware-aware capabilities built around `arduino-cli` and physical microcontrollers.

---

## Key Features

### 1. Real-Time Board Synchronization
- **Live IDE Dropdown Sync**: Hooks directly into Arduino IDE 2.x's internal API (`dankeboy36.vscode-arduino-api`). When you change your target board in the top toolbar dropdown (e.g. from *Arduino Uno* to *ESP32 Dev Module* or *Arduino Uno R4 WiFi*), Copilot instantly updates its hardware context in real time.
- **`sketch.yaml` Support**: Automatically detects board profiles and configurations defined in your sketch directory.
- **Interactive Board Selector**: Click the active board chip in the chat header to open a QuickPick menu listing:
  - Physically connected USB microcontrollers with their COM/serial ports
  - All installed cores from the Arduino Boards Manager
  - Popular microcontroller presets (ESP32-S3, ESP32-C3, Pico, Uno R4, Nano, Mega, etc.)
- **Chat Intent Switching**: Type natural commands like `"set board to esp32-s3"`, `"switch board to uno r4 wifi"`, or `"use board pico"`.
- **Hardware-Aware Prompting**: Automatically informs GPT-4o of the active board's architecture, CPU clock speed, operating logic level (3.3V vs 5.0V), flash memory, dynamic SRAM limits, and pin constraints.

### 2. Direct Code Editing with Instant Rollback
- **In-Place File Modifications**: Instead of just printing suggested code blocks for manual copy-pasting, Copilot can directly modify active sketch files (`.ino`, `.cpp`, `.h`).
- **Standard IDE Undo**: Uses `vscode.WorkspaceEdit` so edits seamlessly integrate into the IDE's native Undo stack (`Cmd+Z` / `Ctrl+Z`).
- **One-Click Revert**: Every AI-applied edit renders an interactive card in chat with an **[↩ Revert Edit]** button for instant rollback.

### 3. Automated Compile & Fix Loop
- **⚡ Verify & Compile**: Invokes the bundled or system `arduino-cli` backend to verify and compile your sketch, reporting program storage (Flash) and dynamic memory (RAM) usage.
- **🛠️ Fix Errors**: Parses compiler diagnostics and line numbers, invokes Copilot with tool calling (`edit_sketch_file`), applies the fix directly to your sketch tabs, and automatically re-compiles with `arduino-cli` to verify the build succeeds.

### 4. Physical Computing & Embedded Utilities
- **📌 Check Pinout**: Validates PWM, analog input, external interrupt, I2C, and SPI pin capabilities against the active board's hardware layout (e.g. warning if connecting 5V signals to 3.3V GPIOs on ESP32 or RP2040).
- **🔌 Wire Component**: Generates ASCII circuit schematics, pinout connection tables, resistor calculations, and electrical safety notes for sensors, actuators, and displays.
- **🚀 Upload Sketch**: Initiates uploads to connected microcontrollers over serial/USB with actionable bootloader troubleshooting guidance.
- **Serial Crash Decoder**: Diagnoses ESP32 Guru Meditation Error stack traces and detects baud rate mismatches between your sketch `Serial.begin(...)` and the Serial Monitor.

### 5. Native Chat Experience
- **Arduino Themed UI**: Dark-mode interface designed with official Arduino teal and charcoal styling.
- **Clipboard Support**: Full keyboard shortcut support (`Cmd+C`, `Cmd+V`, `Cmd+A`) and native context-menu paste within Electron webviews.
- **Code Block Actions**: Syntax-highlighted code blocks with dedicated **Copy** and **Apply to Sketch** buttons.
- **Device Flow & Token Sharing**: Reads existing local Copilot credentials from `~/.config/github-copilot/apps.json` or provides standard GitHub OAuth Device Flow authentication directly in the panel.

### 6. Inline Code Completions (Ghost Text)
- **Real-Time Ghost Text Suggestions**: As you type code in your `.ino`, `.cpp`, `.c`, or `.h` sketch files, Copilot automatically streams and renders context-aware completions directly inline.
- **Press `Tab` to Accept**: Accept the suggested code with `Tab` or dismiss by continuing to type.
- **Manual Trigger**: Trigger completions at any cursor position with `Option + \` (macOS) or `Alt + \` (Windows/Linux).
- **Status Bar Integration**: Dedicated status indicator in the Arduino IDE bottom status bar allows viewing Copilot connectivity, changing completion models, and toggling suggestions on/off.
- **Fully Unified with Theia**: Integrated directly with Eclipse Theia's `registerInlineCompletionItemProvider` API so no secondary extensions are required.

### 7. Dynamic Model Discovery & Enterprise Endpoints
- **Copilot `/models` Discovery**: Dynamically queries GitHub Copilot's `/models` endpoint to discover entitled models available on your subscription.
- **Header Model Picker**: Convenient dropdown menu in the chat header allowing instant switching between **GPT-4o**, **Claude 3.5 Sonnet**, **o1-mini**, and **GPT-4o mini**.
- **Enterprise & Business Endpoint Resolution**: Easily route completions and token management to custom GitHub Enterprise servers or business endpoints via `arduino.copilot.apiBaseUrl` or the `COPILOT_API_URL` environment variable.

#### Chat with your own Gemini API key
In the full extension Copilot is the default, and a personal Gemini API key works for chat too. The student package, TXP Copilot, uses only the Gemini key and asks for it at the top of the chat.

1. Open the model menu in the chat header and choose **Use your own Gemini API key…** (or run *Arduino Copilot: Set Gemini API Key for Chat*).
2. Get a key from [Google AI Studio](https://aistudio.google.com/apikey) and paste it. The key is checked with Google, saved in the IDE's secure storage, and sent only to Google.
3. Pick any model marked **Your Gemini key**. Course knowledge, summary search and sketch editing work the same way.

- **Google requires Gemini API users to be 18 or older.**
- **An API key is not a Gemini subscription.** Google AI Pro and student plans cannot be connected directly.
- **Free keys have usage limits, and Google may use their content to improve its products.** Some models need a paid key.
- **Code completion (ghost text) still needs Copilot.**

### 8. Extensible Agent Skills System
- **Built-in Physical Computing Skills**: Shipped with 5 specialized embedded development skills that guide Copilot's reasoning and code generation:
  - 📌 **Pinout & Hardware Safety Advisor**: Prevents 5V/3.3V logic level mismatches, verifies dedicated I2C/SPI bus pins, and enforces GPIO sink/source current limits.
  - 📚 **Library & Dependency Helper**: Recommends vetted community libraries, correct `#include` syntax, and architecture-specific portability advice.
  - ⏱️ **Non-Blocking Timing & State Machines**: Eliminates blocking `delay()` calls in favor of robust `millis()` timestamp tracking and FSMs.
  - 📊 **Serial Telemetry & Plotter Formatter**: Formats multi-variable data for the Arduino IDE Serial Plotter and ensures SRAM optimization with `F()`.
  - 🔋 **Low-Power & Battery IoT Expert**: Configures sleep modes, watchdog wake-ups, and peripheral power-down states.
- **User-Defined Custom Skills**: Augment Copilot with your own domain guidelines! Place Markdown files with YAML frontmatter in `<sketchFolder>/.skills/*.md` or `~/.arduinoIDE/skills/*.md`.
- **Interactive Skills Drawer**: Click the **🧠 Skills** button in the chat header to toggle skills on or off, or click **➕ New Custom Skill** to scaffold a new skill template file inside your sketch.

---

### 9. TXP Course Mode (for TXP students)

This variant is set up for students of the **TXP** physical computing course ([txpclass.com](https://txpclass.com)). It is on by default (`arduino.copilot.txp.enabled`).

- **Knows what the class has learned.** The assistant reads the course context file [`course.txt`](https://txpclass.com/course.txt), which the teacher updates every week. It covers what students already know, what comes later, the course vocabulary, and how the course wants help to be given. The extension checks for a new version every hour (`arduino.copilot.txp.refreshHours`) and counts a lesson as taught once its summary is published, keeps the last copy for offline use, and shows the version in the chat header (`TXP2027 · lessons 1–7 of 13 · updated …`). Click the header to update right away.
- **Answers from the lesson summaries.** The assistant can search the lesson summaries (Hebrew or English questions). It answers in the course's words and links to the right lesson and section. The lesson list comes from the site itself, so new summaries appear automatically.
- **Summaries inside the IDE.** **📖 Summaries** opens the course site beside the code (split view). **⛶** opens it as the main window. The viewer has a lesson picker, Split/Main buttons, "open in browser", and **🤖 Ask about this lesson**. Lesson links in the chat open in the viewer.
- **Commands** (category *TXP*): *Open Lesson Summaries*, *…Beside the Code*, *…as Main Window*, *Open Lesson Summary…*, *Update Course Info Now*, *Explain Selected Code (Course Words)* (also in the editor right-click menu).
- **Settings:** `arduino.copilot.txp.siteUrl`, `arduino.copilot.txp.courseContextUrl`, `arduino.copilot.txp.refreshHours`, `arduino.copilot.txp.summariesOpenMode` (`remember` / `split` / `main`).

Turning TXP mode off brings back the general Arduino Copilot behaviour.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                       Arduino IDE 2.x                       │
│  ┌───────────────────────┐       ┌───────────────────────┐  │
│  │  Board Dropdown /     │       │  Active Sketch Editor │  │
│  │  vscode-arduino-api   │       │  (.ino, .cpp, .h)     │  │
│  └───────────┬───────────┘       └───────────▲───────────┘  │
└──────────────┼───────────────────────────────┼──────────────┘
               │ onDidChange('fqbn')           │ applyFileEdit
┌──────────────▼───────────────────────────────┴──────────────┐
│                  Arduino Copilot Extension                  │
│                                                             │
│   ┌─────────────────────────┐   ┌───────────────────────┐   │
│   │   BoardContextService   │   │     SketchService     │   │
│   │ (Hardware profiles,     │   │ (Tab manager, AST,    │   │
│   │  pinouts & constraints) │   │  revert history)      │   │
│   └───────────┬─────────────┘   └───────────▲───────────┘   │
│               │                             │               │
│   ┌───────────▼─────────────────────────────┴───────────┐   │
│   │                 CopilotCliAgentBridge               │   │
│   │   (System prompt assembly, tool dispatch loop)      │   │
│   └───────────┬─────────────────────────────▲───────────┘   │
│               │                             │               │
│   ┌───────────▼─────────────┐   ┌───────────┴───────────┐   │
│   │    ArduinoCliService    │   │   CopilotApiService   │   │
│   │  (compile, upload,      │   │ (OAuth token cache,   │   │
│   │   board details)        │   │  GPT-4o SSE streaming)│   │
│   └─────────────────────────┘   └───────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

---

## Getting Started

### Prerequisites
- [Arduino IDE 2.x](https://www.arduino.cc/en/software) (version 2.2.0 or newer)
- Node.js 22.14 or newer (the repo's `engines` field; `.nvmrc` pins 22.21.1). On Node older than 22.18, ESLint needs `NODE_OPTIONS=--experimental-strip-types` because its config is TypeScript; the pre-commit hook sets this for you.
- An active [GitHub Copilot](https://github.com/features/copilot) subscription (Individual, Business, or Enterprise)

### Installation

#### For students
Quit Arduino IDE, paste one line, and open the IDE again. From version 1.1.0 it checks for newer versions by itself and asks before updating; the same line also updates. (Available once the contents of `.build/txp-release/` are uploaded to `txpclass.com/copilot/`.)

macOS, in **Terminal**:
```bash
curl -fsSL https://txpclass.com/copilot/install.sh | sh
```
Windows, in **PowerShell**:
```powershell
irm https://txpclass.com/copilot/install.ps1 | iex
```
The previous version is kept in `~/.arduinoIDE/txp-copilot-backup/`.

#### Option A: Direct Deployment to Arduino IDE (Development)
1. Clone this repository:
   ```bash
   git clone https://github.com/itaylaniado/ArduinoIDE-copilot-chat.git
   cd ArduinoIDE-copilot-chat
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Compile the extension bundle:
   ```bash
   npx tsx .esbuild.ts --dev
   ```
4. Copy the compiled distribution to Arduino IDE's plugin directory:
   ```bash
   mkdir -p ~/.arduinoIDE/deployedPlugins/copilot-chat-0.44.0/extension/dist
   cp dist/extension.js dist/main.css dist/main.js ~/.arduinoIDE/deployedPlugins/copilot-chat-0.44.0/extension/dist/
   cp package.json ~/.arduinoIDE/deployedPlugins/copilot-chat-0.44.0/extension/
   ```
5. Restart Arduino IDE 2.x. Open the **TXP Copilot** view in the right sidebar. If an earlier version left it on the left, turn **TXP Copilot** off and on again in the **View** menu, or drag its icon to the right edge.

#### Option B: Build a VSIX and the student installer
```bash
./script/txp/release.sh
```
This creates `.build/txp-release/` with the TXP Copilot VSIX, its checksum and the installers for macOS and Windows. Raise `VERSION` in `script/txp/build.ts` for each release. Upload `latest.json` last: installed copies read it to find out about the new version.

To collect usage statistics in a Google Sheet (on by default once connected, and each student can turn them off), see [script/txp/stats](script/txp/stats/README.md).

To recommend other extensions to students, give their VSIX files to this script and upload the contents of `.build/txp-recommend/` to `txpclass.com/copilot/`, with `extensions.json` last:
```bash
npx tsx script/txp/recommend.ts first.vsix second.vsix
```
TXP Copilot then shows a 🧩 button with the list, within an hour. Without `extensions.json` on the site there is no button. Check that the license of an extension allows sharing it, and try it in Arduino IDE first. Extensions that are already installed are not updated.

TXP Copilot (`txpclass.txp-copilot`) holds only the Arduino chat and TXP course features, built from `standaloneExtension.ts`. Its chat runs only on the student's own Gemini API key: GitHub sign-in and Copilot models are left out, and the build fails if that code gets in. Google's [Gemini API terms](https://ai.google.dev/gemini-api/terms) require users to be 18 or older and do not allow apps aimed at, or likely to be used by, people under 18. The full extension must not be given to students: it bundles `@vscode/copilot-api` and `@anthropic-ai/claude-agent-sdk`, whose licenses do not allow sharing them in other products. The student build fails if a package without an approved license gets in. Copilot's inline code completion depends on those packages, so TXP Copilot does not have it.
Arduino IDE has no screen for installing plugins, so to install a VSIX by hand:

1. Quit Arduino IDE.
2. Remove any earlier copy from both `~/.arduinoIDE/plugins/` and `~/.arduinoIDE/deployedPlugins/`. The IDE unpacks each VSIX once and never overwrites it.
3. Copy the `.vsix` into `~/.arduinoIDE/plugins/` and start the IDE.

---

## Running Tests

Run the Arduino unit tests (vitest):
```bash
npx vitest run src/extension/arduino/test
```

Run the standalone pure test suite:
```bash
node src/extension/arduino/test/vscode-node/verifyPure.mjs
```

Lint the Arduino sources the way the pre-commit hook does:
```bash
NODE_OPTIONS=--experimental-strip-types npx eslint --max-warnings=0 src/extension/arduino
```

Code under `src/extension/arduino/` follows the repo's layering rule: each feature folder keeps its files in a `common/` (no `vscode` or Node imports, e.g. `txp/common/txpParsing.ts`) or `vscode-node/` subfolder. The webview's `main.js` and `main.css` live in `webview/common/`; the build generates `webview/vscode-node/webviewAssets.ts` from them and copies them to `dist/`.

The test suite covers:
- Arduino pinout and voltage logic level verification
- Sketch memory optimization heuristics (AVR `F()` macro, blocking `delay()`, ISR `volatile`)
- Serial monitor crash dump parsing (ESP32 Guru Meditation) and baud rate detection
- Compiler error diagnostic parsing
- GitHub Copilot authentication and token persistence
- Direct code editing, streaming tool delta accumulation, and revert rollback
- `sketch.yaml` profile parsing and dynamic FQBN resolution

---

## Contributing

Contributions are welcome! Please feel free to submit issues or pull requests to help improve microcontroller workflows, add support for additional hardware cores, or refine error diagnosis routines.

---

## License

This project is licensed under the [MIT License](LICENSE.txt).
Based on the VS Code Copilot Chat extension architecture. Copyright (c) Microsoft Corporation and Arduino Copilot Chat contributors.
