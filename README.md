# Esper

Two focused MCP App workspaces for **Google Antigravity**:

- **Esper Docs** — Editorial dark-mode reading library and live-updating viewer for Docs, Markdown, PDFs, HTML documents, and specs.
- **Esper Canvas** — Multi-artboard visual UI design studio for mockups, interactive previews, and multi-page flows.

## Features

- **Live Streaming & Auto-Refresh (Claude-style)** — Watch documents update live as the agent streams edits (`ontoolinputpartial` / `ontoolinput`), with scroll preservation, live status badge, diff block highlights, background revision sync (for `save_doc` / `save_canvas`), and automatic disk sync for imported local files.
- **1-Call Workflow** — Agents save and display docs or multi-artboard mockups in a single tool call (`open_esper_docs` / `open_esper_canvas`).
- **Session Isolation & Sharing** — Every session starts clean; share artifacts across sessions via `esper://` links or across machines via portable `.esper.json` bundles.
- **Built-in Editing & Export** — Inline Markdown/section/HTML editing, Markdown copy, and one-click export to Downloads (`.html`, `.md`, `.pdf`, `.esper.json`).

## Installation (Antigravity Plugin)

Clone into your Antigravity plugins directory and install dependencies:

```bash
git clone https://github.com/vristyboy-spec/esper.git ~/.gemini/config/plugins/esper
cd ~/.gemini/config/plugins/esper
npm install
```

On Windows PowerShell:

```powershell
git clone https://github.com/vristyboy-spec/esper.git "$env:USERPROFILE\.gemini\config\plugins\esper"
cd "$env:USERPROFILE\.gemini\config\plugins\esper"
npm install
```

Antigravity automatically discovers plugins placed under `~/.gemini/config/plugins/<name>/`.

## Development

Rebuild the self-contained MCP App UI bundles (`dist/canvas.html` and `dist/artifacts.html`) after editing files in `ui/`:

```bash
npm run build:ui
```

### Project Structure

```text
esper/
├── plugin.json          # Antigravity plugin manifest
├── mcp_config.json      # MCP server launcher config
├── server/
│   ├── index.mjs        # MCP server, tools, and UI resources
│   ├── store.mjs        # Local artifact store & importers (MD, PDF, HTML)
│   └── export.mjs       # Downloads exporter
├── ui/
│   ├── artifacts.js     # Esper Docs app (live streaming + auto-sync)
│   ├── canvas.js        # Esper Canvas app
│   ├── canvas-board.js  # Pan/zoom artboard renderer
│   ├── doc-viewer.js    # Editorial Markdown/section/PDF viewer
│   ├── shared.js        # Icons, Markdown renderer, helpers
│   └── styles.css       # Shared dark-mode theme & animations
├── scripts/
│   └── build-ui.mjs     # esbuild single-file HTML bundler
├── skills/esper/        # Agent skill instructions
└── rules/AGENTS.md      # Agent workspace rules
```

## License

[MIT](./LICENSE)
