import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  ArtifactStore,
  makeId,
  nowIso,
  formatShortDate,
  importLocalFile,
  importLocalCanvasFile,
  resolveCanvasFrameHtml,
  makeEsperLink,
  parseEsperLink,
  buildPortableEsperBundle,
  parsePortableEsperBundle,
} from './store.mjs';
import { exportArtifactToDownloads } from './export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function parseArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const dataDir = parseArg('--data-dir=', path.join(PLUGIN_ROOT, '.data'));
const canvasHtmlPath =
  process.env.REPLICANT_CANVAS_HTML || path.join(PLUGIN_ROOT, 'dist', 'canvas.html');
const artifactsHtmlPath =
  process.env.REPLICANT_ARTIFACTS_HTML || path.join(PLUGIN_ROOT, 'dist', 'artifacts.html');

const store = new ArtifactStore(dataDir);

const CANVAS_URI = 'ui://esper/canvas.html';
const DOCS_URI = 'ui://esper/docs.html';

// Both views are reachable from Side Pane (aux_pane).
const CANVAS_ENTRY_META = {
  ui: { resourceUri: CANVAS_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Esper Canvas', hideFloatingComposer: true },
    ],
  },
};

const DOCS_ENTRY_META = {
  ui: { resourceUri: DOCS_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Esper Docs', hideFloatingComposer: true },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const server = new McpServer({
  name: 'esper',
  version: '2.3.0',
});

// Cached HTML reader with mtime check for instant opens + live rebuild pickup.
const htmlCache = new Map();
function readHtmlFile(filePath, label) {
  try {
    const stat = fs.statSync(filePath);
    const cached = htmlCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.text;
    const text = fs.readFileSync(filePath, 'utf8');
    htmlCache.set(filePath, { mtimeMs: stat.mtimeMs, text });
    return text;
  } catch (err) {
    return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;color:#ccc;background:#111"><h3>${label} UI missing</h3><pre>${String(err)}</pre></body></html>`;
  }
}

// --- UI Resources ---
server.registerResource(
  'esper-canvas-ui',
  CANVAS_URI,
  {
    title: 'Esper Canvas',
    description: 'Visual UI design studio for multi-artboard mockups.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: CANVAS_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readHtmlFile(canvasHtmlPath, 'Esper Canvas'),
      },
    ],
  }),
);

server.registerResource(
  'esper-docs-ui',
  DOCS_URI,
  {
    title: 'Esper Docs',
    description: 'Reading library and editorial viewer for Docs, Markdown, PDFs, and specs.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: DOCS_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readHtmlFile(artifactsHtmlPath, 'Esper Docs'),
      },
    ],
  }),
);

// --- Shared Schemas ---
const DocSectionSchema = z.object({
  id: z.string().optional(),
  heading: z.string().describe('Section heading'),
  body: z.string().default('').describe('Markdown body text'),
  visualHtml: z
    .string()
    .optional()
    .default('')
    .describe('Optional self-contained HTML snippet rendered as a live visual card'),
  visualHeight: z.number().optional().default(260).describe('Visual card height in px'),
  caption: z.string().optional().default(''),
});

const FrameSchema = z.object({
  id: z.string().optional(),
  title: z.string().describe('Artboard frame label (e.g. "Notes", "Full-screen timer")'),
  width: z.number().optional().default(960).describe('Viewport width in px (960 desktop, 390 mobile)'),
  height: z.number().optional().default(600).describe('Viewport height in px'),
  html: z.string().describe('Self-contained HTML/CSS document for the artboard'),
  notes: z.string().optional().default(''),
});

const GroupSchema = z.object({
  id: z.string().optional(),
  title: z.string().describe('Section heading above this group of artboards'),
  frames: z.array(FrameSchema).min(1),
});

const UpsertFrameInlineSchema = z.object({
  groupTitle: z.string().optional().default('Screens'),
  frameId: z.string().optional().describe('Existing frame ID to replace, or omit to append'),
  title: z.string(),
  width: z.number().optional().default(960),
  height: z.number().optional().default(600),
  html: z.string().describe('Self-contained HTML/CSS'),
  notes: z.string().optional().default(''),
});

// --- Mutation Helpers ---

function upsertDocRecord(data, params) {
  const iso = nowIso();
  let imported = null;
  if (params.filePath) {
    imported = importLocalFile(params.filePath, {
      title: params.title,
      author: params.author,
      tag: params.tag,
      date: params.date,
    });
  }

  const id = params.artifactId || makeId('doc');
  const existingIdx = data.artifacts.findIndex((a) => a.id === id);
  const prev = existingIdx >= 0 ? data.artifacts[existingIdx] : null;

  const format =
    params.format ||
    imported?.format ||
    prev?.format ||
    (params.markdown && !(params.sections?.length) ? 'md' : 'doc');

  const sections = params.sections?.length
    ? params.sections.map((s) => ({
        id: s.id || makeId('sec'),
        heading: s.heading,
        body: s.body ?? '',
        visualHtml: s.visualHtml ?? '',
        visualHeight: s.visualHeight ?? 260,
        caption: s.caption ?? '',
      }))
    : imported?.sections ?? prev?.sections ?? [];

  const markdown =
    params.markdown !== undefined
      ? params.markdown
      : imported?.markdown ?? (params.sections?.length ? '' : prev?.markdown ?? '');

  const resolvedFilePath = imported?.filePath ?? params.filePath ?? prev?.filePath ?? null;
  let fileMtimeMs = prev?.fileMtimeMs ?? null;
  if (resolvedFilePath && (imported || !fileMtimeMs)) {
    try {
      fileMtimeMs = fs.statSync(resolvedFilePath).mtimeMs;
    } catch {
      // ignore if file missing
    }
  }

  const nextArtifact = {
    id,
    title: params.title || imported?.title || prev?.title || 'Untitled doc',
    type: 'doc',
    format,
    openInCanvas: false,
    starred: prev?.starred ?? false,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
    filePath: resolvedFilePath,
    fileMtimeMs,
    pdfMeta: imported?.pdfMeta ?? prev?.pdfMeta ?? null,
    meta: {
      date: params.date || imported?.meta?.date || prev?.meta?.date || formatShortDate(),
      author: params.author || imported?.meta?.author || prev?.meta?.author || 'Antigravity',
      tag:
        params.tag ||
        imported?.meta?.tag ||
        prev?.meta?.tag ||
        (format === 'md' ? 'Markdown' : format === 'pdf' ? 'PDF' : 'Doc'),
    },
    markdown,
    sections,
  };

  if (existingIdx >= 0) {
    data.artifacts[existingIdx] = nextArtifact;
  } else {
    data.artifacts.push(nextArtifact);
  }
  data.activeArtifactId = id;
  store.save(data);
  return nextArtifact;
}

function upsertCanvasRecord(data, params) {
  const iso = nowIso();
  const id = params.artifactId || makeId('canvas');
  const existingIdx = data.artifacts.findIndex((a) => a.id === id);
  const prev = existingIdx >= 0 ? data.artifacts[existingIdx] : null;

  const nextArtifact = {
    id,
    title: params.title || prev?.title || 'Untitled canvas',
    type: 'canvas',
    format: 'canvas',
    openInCanvas: true,
    starred: prev?.starred ?? false,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
    sourceFilePath: params.sourceFilePath ?? prev?.sourceFilePath ?? null,
    groups: params.groups.map((g) => ({
      id: g.id || makeId('grp'),
      title: g.title,
      frames: g.frames.map((f) => ({
        id: f.id || makeId('frm'),
        title: f.title,
        width: f.width ?? 960,
        height: f.height ?? 600,
        bundleKey: f.bundleKey,
        lazyHtml: f.lazyHtml ? true : undefined,
        html: f.html ?? '',
        notes: f.notes ?? '',
      })),
    })),
  };

  if (existingIdx >= 0) {
    data.artifacts[existingIdx] = nextArtifact;
  } else {
    data.artifacts.push(nextArtifact);
  }
  data.activeArtifactId = id;
  store.save(data);
  return nextArtifact;
}

function upsertSingleFrameRecord(data, artifactId, frameParams) {
  let target = data.artifacts.find((a) => a.id === artifactId && a.type === 'canvas');
  if (!target && !artifactId) {
    // Fallback to active canvas if omitted
    target = data.artifacts.find((a) => a.id === data.activeArtifactId && a.type === 'canvas');
  }
  if (!target) {
    return null;
  }

  const groupTitle = frameParams.groupTitle || 'Screens';
  const nextFrame = {
    id: frameParams.frameId || makeId('frm'),
    title: frameParams.title,
    width: frameParams.width ?? 960,
    height: frameParams.height ?? 600,
    html: frameParams.html,
    notes: frameParams.notes ?? '',
  };

  let replaced = false;
  if (frameParams.frameId) {
    for (const grp of target.groups || []) {
      const idx = (grp.frames || []).findIndex((f) => f.id === frameParams.frameId);
      if (idx >= 0) {
        grp.frames[idx] = nextFrame;
        replaced = true;
        break;
      }
    }
  }

  if (!replaced) {
    target.groups = target.groups || [];
    let grp = target.groups.find((g) => g.title.toLowerCase() === groupTitle.toLowerCase());
    if (!grp) {
      grp = { id: makeId('grp'), title: groupTitle, frames: [] };
      target.groups.push(grp);
    }
    grp.frames.push(nextFrame);
  }

  target.openInCanvas = true;
  target.updatedAt = nowIso();
  data.activeArtifactId = target.id;
  store.save(data);
  return { target, frame: nextFrame };
}

// --- Lightweight Payload Builders (Keep trajectory < 600 KB & instant) ---

function buildCanvasPayload(data, message, activeId = null) {
  const active = activeId ? data.artifacts.find((a) => a.id === activeId) || null : null;
  const activeBytes = active ? Buffer.byteLength(JSON.stringify(active), 'utf8') : 0;
  const sendActive = active && activeBytes < 600_000 ? active : null;
  const shareLink = active ? makeEsperLink(active) : null;
  const indexItem = active
    ? store.buildIndex({ artifacts: [active] }, { includeThumbs: false })[0]
    : null;

  return {
    content: [
      {
        type: 'text',
        text: active
          ? `${message} Active: "${active.title}" (id=${active.id}, shareLink=${shareLink}).`
          : `${message} Ready in blank session state.`,
      },
    ],
    structuredContent: {
      openedArtifactId: active?.id ?? null,
      activeArtifactId: active?.id ?? null,
      shareLink,
      indexItem,
      activeArtifact: sendActive,
      needsFetchActive: Boolean(active && !sendActive),
    },
  };
}

function buildArtifactsPayload(data, message, { filter = null, openArtifactId = null } = {}) {
  const openArt = openArtifactId
    ? data.artifacts.find((a) => a.id === openArtifactId) || null
    : null;
  const shareLink = openArt ? makeEsperLink(openArt) : null;
  const indexItem = openArt
    ? store.buildIndex({ artifacts: [openArt] }, { includeThumbs: true })[0]
    : null;

  const openBytes = openArt ? Buffer.byteLength(JSON.stringify(openArt), 'utf8') : 0;
  const sendOpen = openArt && openBytes < 480_000 ? openArt : null;

  const payloadObj = {
    openedArtifactId: openArt?.id ?? null,
    activeArtifactId: openArt?.id ?? null,
    shareLink,
    indexItem,
    initialFilter: filter || undefined,
    openArtifact: sendOpen,
    openArtifactId: openArt?.id ?? undefined,
  };

  return {
    content: [
      {
        type: 'text',
        text: openArt
          ? `${message} Viewing "${openArt.title}" (id=${openArt.id}, shareLink=${shareLink}).`
          : `${message} Ready in blank session state.`,
      },
    ],
    structuredContent: payloadObj,
  };
}

function createBlankArtifact(data, type, title) {
  const iso = nowIso();
  if (type === 'doc') {
    const doc = {
      id: makeId('doc'),
      title: title || 'Untitled document',
      type: 'doc',
      format: 'md',
      openInCanvas: false,
      starred: false,
      createdAt: iso,
      updatedAt: iso,
      filePath: null,
      pdfMeta: null,
      meta: {
        date: formatShortDate(),
        author: 'Esper',
        tag: 'Document',
      },
      markdown: '',
      sections: [],
    };
    data.artifacts.push(doc);
    data.activeArtifactId = doc.id;
    store.save(data);
    return doc;
  }
  const canvas = {
    id: makeId('canvas'),
    title: title || 'Untitled design',
    type: 'canvas',
    format: 'canvas',
    openInCanvas: true,
    starred: false,
    createdAt: iso,
    updatedAt: iso,
    sourceFilePath: null,
    groups: [],
    pages: [{ id: 'page_1', title: 'Page 1', groups: [] }],
    activePageId: 'page_1',
  };
  data.artifacts.push(canvas);
  data.activeArtifactId = canvas.id;
  store.save(data);
  return canvas;
}

function writePortableEsperFile(artifact) {
  const downloadsDir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const safeName =
    String(artifact.title || 'esper')
      .replace(/[<>:"/\\|?*]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'esper';
  const fileName = `${safeName}.esper.json`;
  const bundle = buildPortableEsperBundle(artifact);
  const bundleJson = JSON.stringify(bundle, null, 2);
  const savedPath = path.join(downloadsDir, fileName);
  fs.writeFileSync(savedPath, bundleJson, 'utf8');
  return { savedPath, fileName, bundleJson, shareLink: bundle.shareLink };
}

// --- Entrypoint Tools (1-Call Save + Display!) ---

server.registerTool(
  'open_esper_canvas',
  {
    title: 'Esper Canvas',
    description:
      'FAST 1-CALL Esper Canvas tool. Opens Esper Canvas in a blank state unless given content, a filePath, an artifactId, an esper:// share link, or a portable .esper.json shareFilePath.',
    inputSchema: {
      artifactId: z.string().optional().describe('Existing artifact ID to focus or update.'),
      link: z
        .string()
        .optional()
        .describe('Esper share link (e.g. esper://canvas/canvas_xxxx or esper://doc/doc_xxxx) to open in this session.'),
      shareFilePath: z
        .string()
        .optional()
        .describe('Absolute local path to a portable .esper.json file to import & open in this session.'),
      title: z.string().optional().describe('Canvas title (when creating/updating).'),
      filePath: z
        .string()
        .optional()
        .describe(
          'Absolute local path to an HTML mockup or packed multi-board HTML export to import & open instantly in Esper Canvas.',
        ),
      groups: z
        .array(GroupSchema)
        .optional()
        .describe('Artboard groups to save & immediately render in Esper Canvas (1-call design).'),
      upsertFrame: UpsertFrameInlineSchema.optional().describe(
        'Add or replace a single frame in an existing canvas and immediately refresh.',
      ),
    },
    _meta: CANVAS_ENTRY_META,
  },
  async ({ artifactId, link, shareFilePath, title, filePath, groups, upsertFrame } = {}) => {
    const data = store.load();
    let targetId = artifactId || null;
    let msg = 'Esper Canvas ready.';

    if (shareFilePath) {
      try {
        const absPath = path.resolve(shareFilePath);
        if (!fs.existsSync(absPath)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Share file not found: ${absPath}` }],
          };
        }
        const raw = fs.readFileSync(absPath, 'utf8');
        const importedArt = parsePortableEsperBundle(raw);
        if (title) importedArt.title = title;
        data.artifacts.push(importedArt);
        data.activeArtifactId = importedArt.id;
        store.save(data);
        targetId = importedArt.id;
        msg = `Imported shared Esper "${importedArt.title}" from ${path.basename(absPath)}.`;
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to import .esper.json: ${err.message}` }],
        };
      }
    } else if (link) {
      const parsed = parseEsperLink(link);
      if (!parsed) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Invalid Esper link: ${link}` }],
        };
      }
      const target = data.artifacts.find((a) => a.id === parsed.id);
      if (!target) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Esper artifact not found for link: ${link}` }],
        };
      }
      target.updatedAt = nowIso();
      data.activeArtifactId = target.id;
      store.save(data);
      targetId = target.id;
      msg = `Opened shared Esper "${target.title}".`;
    } else if (filePath) {
      try {
        const imported = importLocalCanvasFile(filePath, { title });
        const saved = upsertCanvasRecord(data, {
          artifactId,
          title: imported.title,
          sourceFilePath: imported.sourceFilePath,
          groups: imported.groups,
        });
        targetId = saved.id;
        const count = saved.groups.reduce((n, g) => n + g.frames.length, 0);
        msg = `Imported & opened "${saved.title}" (${count} artboards, id=${saved.id}).`;
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to import canvas file: ${err.message}` }],
        };
      }
    } else if (groups && groups.length > 0) {
      const saved = upsertCanvasRecord(data, { artifactId, title, groups });
      targetId = saved.id;
      msg = `Saved & opened canvas "${saved.title}" (id=${saved.id}).`;
    } else if (upsertFrame) {
      const res = upsertSingleFrameRecord(data, artifactId, upsertFrame);
      if (!res) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Canvas artifact not found: ${artifactId || '(none active)'}` }],
        };
      }
      targetId = res.target.id;
      msg = `Updated frame "${res.frame.title}" (frameId=${res.frame.id}) in "${res.target.title}".`;
    } else if (artifactId) {
      const target = data.artifacts.find((a) => a.id === artifactId);
      if (target) {
        target.openInCanvas = true;
        target.updatedAt = nowIso();
        data.activeArtifactId = target.id;
        store.save(data);
        targetId = target.id;
        msg = `Focused "${target.title}" in Esper Canvas.`;
      } else {
        targetId = null;
      }
    }

    return buildCanvasPayload(data, msg, targetId);
  },
);

server.registerTool(
  'open_esper_docs',
  {
    title: 'Esper Docs',
    description:
      'FAST 1-CALL Esper Docs tool. Opens Esper Docs in a blank state unless given markdown/sections/filePath, an artifactId, an esper:// share link, or a portable .esper.json shareFilePath.',
    inputSchema: {
      artifactId: z.string().optional().describe('Existing doc ID to view directly or update.'),
      link: z
        .string()
        .optional()
        .describe('Esper share link (e.g. esper://doc/doc_xxxx) to open a shared doc in this session.'),
      shareFilePath: z
        .string()
        .optional()
        .describe('Absolute local path to a portable .esper.json file to import & open.'),
      filter: z.enum(['all', 'pinned']).optional().describe('Docs filter.'),
      title: z.string().optional().describe('Document title (auto-detected if filePath provided).'),
      format: z
        .enum(['doc', 'md', 'pdf', 'html'])
        .optional()
        .describe('Reading format badge (auto-detected from filePath or content).'),
      markdown: z
        .string()
        .optional()
        .describe('Full Markdown body to save & display immediately in the editorial reader.'),
      sections: z
        .array(DocSectionSchema)
        .optional()
        .describe('Structured sections with optional live visualHtml cards.'),
      filePath: z
        .string()
        .optional()
        .describe('Absolute local path to a .md, .pdf, .html, or .txt file to import instantly from disk.'),
      author: z.string().optional(),
      tag: z.string().optional(),
      date: z.string().optional(),
    },
    _meta: DOCS_ENTRY_META,
  },
  async (params = {}) => {
    const data = store.load();

    if (params.shareFilePath) {
      try {
        const absPath = path.resolve(params.shareFilePath);
        if (!fs.existsSync(absPath)) {
          return { isError: true, content: [{ type: 'text', text: `Share file not found: ${absPath}` }] };
        }
        const importedArt = parsePortableEsperBundle(fs.readFileSync(absPath, 'utf8'));
        if (params.title) importedArt.title = params.title;
        data.artifacts.push(importedArt);
        data.activeArtifactId = importedArt.id;
        store.save(data);
        return buildArtifactsPayload(data, `Imported shared Esper "${importedArt.title}".`, {
          openArtifactId: importedArt.id,
        });
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Failed to import .esper.json: ${err.message}` }] };
      }
    }

    if (params.link) {
      const parsed = parseEsperLink(params.link);
      if (!parsed) {
        return { isError: true, content: [{ type: 'text', text: `Invalid Esper link: ${params.link}` }] };
      }
      const target = data.artifacts.find((a) => a.id === parsed.id);
      if (!target) {
        return { isError: true, content: [{ type: 'text', text: `Esper artifact not found for link: ${params.link}` }] };
      }
      return buildArtifactsPayload(data, `Opened shared Esper "${target.title}".`, {
        openArtifactId: target.id,
      });
    }

    const hasWrite = Boolean(params.markdown || params.sections?.length || params.filePath);

    if (hasWrite) {
      try {
        const saved = upsertDocRecord(data, params);
        return buildArtifactsPayload(data, `Saved & opened "${saved.title}" (id=${saved.id}).`, {
          openArtifactId: saved.id,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to save doc: ${err.message}` }],
        };
      }
    }

    return buildArtifactsPayload(data, 'Esper Docs ready.', {
      filter: params.filter || null,
      openArtifactId: params.artifactId || null,
    });
  },
);

server.registerTool(
  'share_artifact',
  {
    title: 'Share an Esper artifact across sessions or machines',
    description:
      'Get the esper:// share link for an artifact so another session can open it, and optionally export a portable .esper.json file to Downloads.',
    inputSchema: {
      artifactId: z.string().describe('Artifact ID to share.'),
      exportFile: z
        .boolean()
        .optional()
        .default(false)
        .describe('Also export a self-contained .esper.json file to Downloads for cross-machine sharing.'),
    },
  },
  async ({ artifactId, exportFile = false }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId);
    if (!art) {
      return { isError: true, content: [{ type: 'text', text: `Artifact not found: ${artifactId}` }] };
    }
    const shareLink = makeEsperLink(art);
    if (exportFile) {
      const out = writePortableEsperFile(art);
      return {
        content: [
          {
            type: 'text',
            text: `Share link: ${shareLink}\nPortable file exported to: ${out.savedPath}`,
          },
        ],
        structuredContent: {
          artifactId: art.id,
          title: art.title,
          type: art.type,
          shareLink,
          savedPath: out.savedPath,
          fileName: out.fileName,
        },
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `Share link for "${art.title}": ${shareLink}`,
        },
      ],
      structuredContent: {
        artifactId: art.id,
        title: art.title,
        type: art.type,
        shareLink,
      },
    };
  },
);

// --- Standalone Storage Tools (Backwards-compatible + Fast) ---

server.registerTool(
  'save_doc',
  {
    title: 'Save a Reading / Doc Artifact',
    description:
      'Save or update a Doc, Markdown, PDF, or HTML reading artifact without switching panes. For 1-call save+view, prefer open_esper_docs.',
    inputSchema: {
      artifactId: z.string().optional(),
      title: z.string().optional(),
      format: z.enum(['doc', 'md', 'pdf', 'html']).optional(),
      author: z.string().optional(),
      tag: z.string().optional(),
      date: z.string().optional(),
      markdown: z.string().optional(),
      sections: z.array(DocSectionSchema).optional(),
      filePath: z.string().optional(),
      openInCanvas: z.boolean().optional(),
    },
  },
  async (params) => {
    try {
      const data = store.load();
      const saved = upsertDocRecord(data, params);
      return {
        content: [
          {
            type: 'text',
            text: `Saved ${saved.format} artifact "${saved.title}" (artifactId=${saved.id}).`,
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to save doc: ${err.message}` }],
      };
    }
  },
);

server.registerTool(
  'save_canvas',
  {
    title: 'Save a Mockup Canvas Artifact',
    description:
      'Save or update a multi-artboard visual canvas artifact without switching panes. For 1-call save+display, prefer open_esper_canvas(title, groups).',
    inputSchema: {
      artifactId: z.string().optional(),
      title: z.string(),
      groups: z.array(GroupSchema).min(1),
    },
  },
  async ({ artifactId, title, groups }) => {
    const data = store.load();
    const saved = upsertCanvasRecord(data, { artifactId, title, groups });
    return {
      content: [
        {
          type: 'text',
          text: `Saved canvas artifact "${saved.title}" (artifactId=${saved.id}).`,
        },
      ],
    };
  },
);

server.registerTool(
  'upsert_frame',
  {
    title: 'Add or update a single artboard frame',
    description:
      'Add or replace one artboard frame inside a stored canvas artifact without rewriting the whole board. For 1-call update+refresh, prefer open_esper_canvas(artifactId, upsertFrame).',
    inputSchema: {
      artifactId: z.string().describe('Target canvas artifact ID'),
      groupTitle: z.string().optional().default('Screens'),
      frameId: z.string().optional(),
      title: z.string(),
      width: z.number().optional().default(960),
      height: z.number().optional().default(600),
      html: z.string(),
      notes: z.string().optional().default(''),
    },
  },
  async ({ artifactId, groupTitle, frameId, title, width, height, html, notes }) => {
    const data = store.load();
    const res = upsertSingleFrameRecord(data, artifactId, {
      groupTitle,
      frameId,
      title,
      width,
      height,
      html,
      notes,
    });
    if (!res) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Canvas artifact not found: ${artifactId}` }],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `Saved frame "${res.frame.title}" (frameId=${res.frame.id}) in "${res.target.title}".`,
        },
      ],
    };
  },
);

server.registerTool(
  'list_artifacts',
  {
    title: 'List stored Esper Docs & Canvases',
    description: 'Fast compact list of all stored reading docs and canvas artifacts with IDs, frames, and sections.',
    inputSchema: {},
  },
  async () => {
    const data = store.load();
    const detail = data.artifacts.map((a) => {
      if (a.type === 'doc') {
        return {
          id: a.id,
          type: 'doc',
          format: a.format || 'doc',
          title: a.title,
          shareLink: makeEsperLink(a),
          openInCanvas: Boolean(a.openInCanvas),
          pinned: Boolean(a.starred),
          updatedAt: a.updatedAt,
          filePath: a.filePath || undefined,
          sections: (a.sections || []).map((s) => ({ id: s.id, heading: s.heading })),
        };
      }
      return {
        id: a.id,
        type: 'canvas',
        title: a.title,
        shareLink: makeEsperLink(a),
        openInCanvas: Boolean(a.openInCanvas),
        pinned: Boolean(a.starred),
        updatedAt: a.updatedAt,
        groups: (a.groups || []).map((g) => ({
          id: g.id,
          title: g.title,
          frames: (g.frames || []).map((f) => ({
            id: f.id,
            title: f.title,
            width: f.width,
            height: f.height,
          })),
        })),
      };
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ activeArtifactId: data.activeArtifactId, artifacts: detail }),
        },
      ],
    };
  },
);

server.registerTool(
  'delete_artifact',
  {
    title: 'Delete a stored Esper artifact',
    description: 'Permanently delete a doc or canvas by ID.',
    inputSchema: { artifactId: z.string() },
  },
  async ({ artifactId }) => {
    const data = store.load();
    data.artifacts = data.artifacts.filter((a) => a.id !== artifactId);
    if (data.activeArtifactId === artifactId) {
      data.activeArtifactId =
        data.artifacts.find((a) => a.openInCanvas)?.id ?? data.artifacts[0]?.id ?? null;
    }
    store.save(data);
    return { content: [{ type: 'text', text: `Deleted artifact ${artifactId}.` }] };
  },
);

// --- Fast Incremental App-Only Tools (Tiny Payloads!) ---

server.registerTool(
  'app_get_index',
  {
    title: 'Get artifact index + active item (app only)',
    inputSchema: {
      includeThumbs: z.boolean().optional().default(false),
      artifactId: z.string().optional(),
      typeFilter: z.enum(['all', 'doc', 'canvas']).optional().default('all'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ includeThumbs = false, artifactId, typeFilter = 'all' } = {}) => {
    const data = store.load();
    let index = store.buildIndex(data, { includeThumbs });
    if (typeFilter !== 'all') {
      index = index.filter((a) => a.type === typeFilter);
    }
    const active = artifactId
      ? data.artifacts.find((a) => a.id === artifactId && (typeFilter === 'all' || a.type === typeFilter)) || null
      : null;
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        activeArtifactId: active?.id ?? data.activeArtifactId ?? null,
        index,
        activeArtifact: active,
      },
    };
  },
);

server.registerTool(
  'app_get_artifact',
  {
    title: 'Get one full artifact by ID (app only)',
    inputSchema: { artifactId: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId);
    if (!art) {
      return { isError: true, content: [{ type: 'text', text: `Not found: ${artifactId}` }] };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { artifact: art },
    };
  },
);

server.registerTool(
  'app_get_frame',
  {
    title: 'Get unpacked HTML for one canvas artboard frame (app only)',
    inputSchema: { artifactId: z.string(), frameId: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId, frameId }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId && a.type === 'canvas');
    if (!art) {
      return { isError: true, content: [{ type: 'text', text: `Canvas not found: ${artifactId}` }] };
    }
    const html = resolveCanvasFrameHtml(art, frameId);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { artifactId, frameId, html },
    };
  },
);

server.registerTool(
  'app_patch_artifact',
  {
    title: 'Fast targeted update of one artifact or active tab (app only)',
    inputSchema: {
      artifactId: z.string().optional(),
      activeArtifactId: z.string().nullable().optional(),
      patch: z
        .object({
          title: z.string().optional(),
          starred: z.boolean().optional(),
          openInCanvas: z.boolean().optional(),
          markdown: z.string().optional(),
          sections: z.array(z.any()).optional(),
          groups: z.array(z.any()).optional(),
          pages: z.array(z.any()).optional(),
          activePageId: z.string().optional(),
        })
        .optional(),
      includeThumbs: z.boolean().optional().default(false),
    },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId, activeArtifactId, patch, includeThumbs = false }) => {
    const data = store.load();
    let updated = null;

    if (artifactId && patch) {
      const target = data.artifacts.find((a) => a.id === artifactId);
      if (target) {
        if (patch.title !== undefined) target.title = patch.title;
        if (patch.starred !== undefined) target.starred = patch.starred;
        if (patch.openInCanvas !== undefined) target.openInCanvas = patch.openInCanvas;
        if (patch.markdown !== undefined) target.markdown = patch.markdown;
        if (patch.sections !== undefined) target.sections = patch.sections;
        if (patch.groups !== undefined) target.groups = patch.groups;
        if (patch.pages !== undefined) target.pages = patch.pages;
        if (patch.activePageId !== undefined) target.activePageId = patch.activePageId;
        target.updatedAt = nowIso();
        updated = target;
      }
    }

    if (activeArtifactId !== undefined) {
      data.activeArtifactId = activeArtifactId;
    }

    store.save(data);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        activeArtifactId: data.activeArtifactId,
        index: store.buildIndex(data, { includeThumbs }),
        artifact: updated,
      },
    };
  },
);

server.registerTool(
  'app_duplicate_artifact',
  {
    title: 'Duplicate an artifact (app only)',
    inputSchema: {
      artifactId: z.string(),
      includeThumbs: z.boolean().optional().default(true),
    },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId, includeThumbs = true }) => {
    const data = store.load();
    const src = data.artifacts.find((a) => a.id === artifactId);
    if (!src) {
      return { isError: true, content: [{ type: 'text', text: `Not found: ${artifactId}` }] };
    }
    const iso = nowIso();
    const copy = JSON.parse(JSON.stringify(src));
    copy.id = makeId(src.type === 'canvas' ? 'canvas' : 'doc');
    copy.title = `${src.title} (Copy)`;
    copy.createdAt = iso;
    copy.updatedAt = iso;
    copy.starred = false;
    data.artifacts.push(copy);
    store.save(data);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        activeArtifactId: data.activeArtifactId,
        duplicatedId: copy.id,
        index: store.buildIndex(data, { includeThumbs }),
      },
    };
  },
);

server.registerTool(
  'app_delete_artifact',
  {
    title: 'Delete an artifact (app only)',
    inputSchema: {
      artifactId: z.string(),
      includeThumbs: z.boolean().optional().default(true),
    },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId, includeThumbs = true }) => {
    const data = store.load();
    data.artifacts = data.artifacts.filter((a) => a.id !== artifactId);
    if (data.activeArtifactId === artifactId) {
      data.activeArtifactId =
        data.artifacts.find((a) => a.openInCanvas)?.id ?? data.artifacts[0]?.id ?? null;
    }
    store.save(data);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        activeArtifactId: data.activeArtifactId,
        index: store.buildIndex(data, { includeThumbs }),
      },
    };
  },
);

server.registerTool(
  'app_export_artifact',
  {
    title: 'Export artifact to Downloads folder (app only)',
    inputSchema: {
      artifactId: z.string(),
      format: z.enum(['pdf', 'md', 'html', 'png']).optional().default('html'),
      frameId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId, format = 'html', frameId }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId);
    if (!art) {
      return { isError: true, content: [{ type: 'text', text: `Not found: ${artifactId}` }] };
    }
    try {
      const result = exportArtifactToDownloads(art, {
        format,
        frameId,
        resolveFrameHtml: resolveCanvasFrameHtml,
      });
      return {
        content: [{ type: 'text', text: `Exported to ${result.savedPath}` }],
        structuredContent: result,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Export failed: ${err.message}` }],
      };
    }
  },
);

server.registerTool(
  'app_get_pdf_base64',
  {
    title: 'Read local PDF bytes as base64 (app only)',
    inputSchema: { artifactId: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId);
    if (!art?.filePath || !fs.existsSync(art.filePath)) {
      return { isError: true, content: [{ type: 'text', text: 'PDF file not found on disk' }] };
    }
    const buf = fs.readFileSync(art.filePath);
    if (buf.length > 8_000_000) {
      return { isError: true, content: [{ type: 'text', text: 'PDF exceeds 8 MB inline download limit' }] };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        fileName: path.basename(art.filePath),
        base64: buf.toString('base64'),
      },
    };
  },
);

// Backwards-compatible app-only tools
server.registerTool(
  'app_get_store',
  {
    title: 'Get full artifact store (app only)',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const data = store.load();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { store: data },
    };
  },
);

server.registerTool(
  'app_save_store',
  {
    title: 'Save full artifact store (app only)',
    inputSchema: { store: z.any() },
    _meta: APP_ONLY_META,
  },
  async ({ store: nextStore }) => {
    if (!nextStore || !Array.isArray(nextStore.artifacts)) {
      return { isError: true, content: [{ type: 'text', text: 'Invalid store payload' }] };
    }
    store.save(nextStore);
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: { store: nextStore },
    };
  },
);

server.registerTool(
  'app_reopen_artifact',
  {
    title: 'Reopen an artifact in Replicant Canvas (app only)',
    inputSchema: { artifactId: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId }) => {
    const data = store.load();
    const target = data.artifacts.find((a) => a.id === artifactId);
    if (!target) {
      return { isError: true, content: [{ type: 'text', text: `Not found: ${artifactId}` }] };
    }
    target.openInCanvas = true;
    target.updatedAt = nowIso();
    data.activeArtifactId = target.id;
    store.save(data);
    return {
      content: [{ type: 'text', text: `Reopened ${target.title}` }],
      structuredContent: {
        activeArtifactId: target.id,
        reopenedId: target.id,
        index: store.buildIndex(data, { includeThumbs: false }),
      },
    };
  },
);

server.registerTool(
  'app_create_blank',
  {
    title: 'Create a new blank canvas or doc artifact (app only)',
    inputSchema: {
      type: z.enum(['canvas', 'doc']),
      title: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ type, title }) => {
    const data = store.load();
    const created = createBlankArtifact(data, type, title);
    const indexItem = store.buildIndex({ artifacts: [created] }, { includeThumbs: true })[0];
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        artifact: created,
        indexItem,
        shareLink: makeEsperLink(created),
      },
    };
  },
);

server.registerTool(
  'app_open_link',
  {
    title: 'Resolve an esper:// share link or ID (app only)',
    inputSchema: {
      link: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ link }) => {
    const parsed = parseEsperLink(link);
    if (!parsed) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Invalid Esper link. Expected esper://canvas/<id> or esper://doc/<id>.' }],
      };
    }
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === parsed.id);
    if (!art) {
      return {
        isError: true,
        content: [{ type: 'text', text: `No Esper found for "${link}".` }],
      };
    }
    const indexItem = store.buildIndex({ artifacts: [art] }, { includeThumbs: true })[0];
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        artifact: art,
        indexItem,
        shareLink: makeEsperLink(art),
      },
    };
  },
);

server.registerTool(
  'app_export_esper',
  {
    title: 'Export portable .esper.json bundle to Downloads (app only)',
    inputSchema: {
      artifactId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ artifactId }) => {
    const data = store.load();
    const art = data.artifacts.find((a) => a.id === artifactId);
    if (!art) {
      return { isError: true, content: [{ type: 'text', text: `Not found: ${artifactId}` }] };
    }
    const out = writePortableEsperFile(art);
    return {
      content: [{ type: 'text', text: `Exported portable Esper to ${out.savedPath}` }],
      structuredContent: {
        savedPath: out.savedPath,
        fileName: out.fileName,
        shareLink: out.shareLink,
        bundleJson: out.bundleJson.length < 480_000 ? out.bundleJson : undefined,
      },
    };
  },
);

server.registerTool(
  'app_import_esper',
  {
    title: 'Import a portable .esper.json bundle into store (app only)',
    inputSchema: {
      bundleJson: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ bundleJson }) => {
    try {
      const data = store.load();
      const importedArt = parsePortableEsperBundle(bundleJson);
      data.artifacts.push(importedArt);
      data.activeArtifactId = importedArt.id;
      store.save(data);
      const indexItem = store.buildIndex({ artifacts: [importedArt] }, { includeThumbs: true })[0];
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          artifact: importedArt,
          indexItem,
          shareLink: makeEsperLink(importedArt),
        },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Import failed: ${err.message}` }],
      };
    }
  },
);

function syncLinkedDocFiles(data, targetIds) {
  let dirty = false;
  const idSet = new Set(targetIds || []);
  for (const art of data.artifacts || []) {
    if (art.type !== 'doc' || !art.filePath || art.format === 'pdf') continue;
    if (idSet.size > 0 && !idSet.has(art.id)) continue;
    try {
      const stat = fs.statSync(art.filePath);
      if (art.fileMtimeMs && stat.mtimeMs <= art.fileMtimeMs) continue;
      const reimported = importLocalFile(art.filePath, {
        title: art.title,
        author: art.meta?.author,
        tag: art.meta?.tag,
        date: art.meta?.date,
      });
      art.markdown = reimported.markdown ?? '';
      art.sections = reimported.sections ?? [];
      art.fileMtimeMs = stat.mtimeMs;
      art.updatedAt = nowIso();
      dirty = true;
    } catch {
      // ignore unreadable/deleted local file
    }
  }
  if (dirty) {
    store.save(data);
  }
  return dirty;
}

server.registerTool(
  'app_get_session_items',
  {
    title: 'Refresh metadata for specific artifact IDs in current session (app only)',
    inputSchema: {
      ids: z.array(z.string()).optional().default([]),
      includeThumbs: z.boolean().optional().default(false),
      sinceIso: z.string().optional(),
      typeFilter: z.enum(['all', 'doc', 'canvas']).optional().default('all'),
      openId: z.string().optional(),
      openUpdatedAt: z.string().optional(),
      lastRevision: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    ids = [],
    includeThumbs = false,
    sinceIso,
    typeFilter = 'all',
    openId,
    openUpdatedAt,
    lastRevision,
  } = {}) => {
    const data = store.load();
    const watchIds = openId ? [...new Set([...ids, openId])] : ids;
    const filesChanged = syncLinkedDocFiles(data, watchIds);
    const revision = store._mtimeMs || Date.now();

    if (!filesChanged && lastRevision !== undefined && lastRevision === revision) {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { unchanged: true, revision },
      };
    }

    const idSet = new Set(ids || []);
    const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
    const matched = (data.artifacts || []).filter((a) => {
      if (typeFilter !== 'all' && a.type !== typeFilter) return false;
      if (idSet.has(a.id)) return true;
      if (!Number.isNaN(sinceMs) && a.updatedAt && Date.parse(a.updatedAt) > sinceMs) {
        return true;
      }
      return false;
    });
    const items = store.buildIndex({ artifacts: matched }, { includeThumbs });

    let openArtifact = undefined;
    if (openId) {
      const target = data.artifacts.find((a) => a.id === openId);
      if (target && (!openUpdatedAt || target.updatedAt !== openUpdatedAt)) {
        const bytes = Buffer.byteLength(JSON.stringify(target), 'utf8');
        if (bytes < 480_000) {
          openArtifact = target;
        }
      }
    }

    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        unchanged: false,
        revision,
        items,
        activeArtifactId: data.activeArtifactId ?? null,
        openArtifact,
      },
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
