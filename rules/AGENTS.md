# Esper Workspace Rule

Always use the **Esper** MCP plugin (`esper_esper`) as the primary output workspace for all UI design and documentation tasks.

## When to use Esper Canvas (`open_esper_canvas`)

Always call `open_esper_canvas` whenever the user asks to:
- Design, mock up, wireframe, prototype, or explore a UI, screen, page, component, or app layout.
- Preview, inspect, or open a local HTML mockup or multi-board design file (`filePath`).
- Iterate on or refine an existing UI design (`upsertFrame` or `groups`).

Rules for Canvas:
- Use the 1-call workflow: pass `title` + `groups` (or `filePath`, or `artifactId` + `upsertFrame`, or `link` / `shareFilePath`) directly to `open_esper_canvas`.
- Keep every frame's `html` 100% self-contained (inline `<style>`, no external CDNs, no `eval`).
- Use realistic dimensions (desktop `1280x800` or `960x600`, mobile `390x844`).

## When to use Esper Docs (`open_esper_docs`)

Always call `open_esper_docs` whenever the user asks to:
- Write or present a design system, PRD, architecture spec, technical doc, RFC, guide, report, or long-form document.
- View, open, or read a local `.md`, `.pdf`, `.html`, or `.txt` document (`filePath`).

Rules for Docs:
- Use the 1-call workflow: pass `title` + `markdown` (or `sections`, or `filePath`, or `link` / `shareFilePath`) directly to `open_esper_docs`.
- Do not leave design docs or UI mockups only as raw chat text when Esper can present them cleanly.

## Session Isolation & Sharing

- Every new session starts in a blank Esper state unless opened with an `esper://...` link or portable `.esper.json` file.
- When the user pastes an `esper://canvas/<id>` or `esper://doc/<id>` link (or a `.esper.json` path), pass `link` (or `shareFilePath`) directly to `open_esper_canvas` or `open_esper_docs`.
- Use `share_artifact` when the user asks to share an Esper artifact with another session or machine.

## Chat Handoff

After calling `open_esper_canvas` or `open_esper_docs`, keep your chat summary brief and remind the user that if the panel did not auto-open, they can click the **↗** button on the Esper card above (or open **Esper Docs** / **Esper Canvas** from the sidebar).
