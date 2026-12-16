---
name: esper
description: >-
  Two focused workspaces for Antigravity: Esper Docs (editorial reading library
  for Docs, Markdown, PDFs, and specs) and Esper Canvas (visual multi-artboard
  UI design studio). Use whenever the user asks for UI mockups, design docs, or
  to view HTML mockups, Markdown, or PDF files.
---

# Esper

Two strictly separated features powered by the **Esper** MCP server:

1. **Esper Docs (`open_esper_docs`)** — Reading artifacts only (Docs, Markdown, PDFs, specs) with clean gallery and dark editorial reader.
2. **Esper Canvas (`open_esper_canvas`)** — UI design only (multi-artboard mockups, pages, interactive preview).

## Fast 1-Call Workflow (Always 1 Call!)

- **Show / create / import a UI Mockup in Esper Canvas (1 call):**
  - From HTML file or Claude Design packed export: `open_esper_canvas({ filePath: "C:/abs/path/mockup.html" })`
  - From a shared Esper link or `.esper.json`: `open_esper_canvas({ link: "esper://canvas/canvas_xxxx" })` or `open_esper_canvas({ shareFilePath: "C:/path/file.esper.json" })`
  - New/updated mockup: `open_esper_canvas({ title, groups })`
  - Single screen update: `open_esper_canvas({ artifactId, upsertFrame: { groupTitle, frameId?, title, width, height, html, notes } })`
- **Show / create / import a Doc, Markdown, or PDF in Esper Docs (1 call):**
  - Markdown: `open_esper_docs({ title, markdown, author?, tag? })`
  - Structured doc with visual HTML cards: `open_esper_docs({ title, sections })`
  - Local `.md` / `.pdf` / `.html` / `.txt`: `open_esper_docs({ filePath: "C:/abs/path/doc.pdf" })`
  - Shared Esper link or `.esper.json`: `open_esper_docs({ link: "esper://doc/doc_xxxx" })` or `open_esper_docs({ shareFilePath: "C:/path/file.esper.json" })`
- **Share across sessions or machines:**
  - `share_artifact({ artifactId, exportFile?: true })` returns an `esper://...` link and optionally exports a portable `.esper.json` file to Downloads.

## Design Quality Tips

- Keep every frame `html` and `visualHtml` self-contained (inline `<style>`, no external CDNs, no `eval`).
- Standard sizes: desktop `1280x800` or `960x600`, mobile `390x844`.
