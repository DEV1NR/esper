import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export function makeId(prefix = 'art') {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function formatShortDate(d = new Date()) {
  return d.toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function decodePdfLiteral(str) {
  return str
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function extractTextFromPdfStream(content) {
  const chunks = [];
  const btRegex = /BT[\s\S]*?ET/g;
  let btMatch;
  while ((btMatch = btRegex.exec(content)) !== null) {
    const block = btMatch[0];
    const lineParts = [];
    // Match TJ arrays and Tj strings
    const tokenRegex = /\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^)\\]|\\.)*)\)\s*Tj/g;
    let tok;
    while ((tok = tokenRegex.exec(block)) !== null) {
      if (tok[1] !== undefined) {
        const inner = tok[1];
        const strRegex = /\(((?:[^)\\]|\\.)*)\)/g;
        let sm;
        let combined = '';
        while ((sm = strRegex.exec(inner)) !== null) {
          combined += decodePdfLiteral(sm[1]);
        }
        if (combined.trim()) lineParts.push(combined);
      } else if (tok[2] !== undefined) {
        const val = decodePdfLiteral(tok[2]);
        if (val.trim()) lineParts.push(val);
      }
    }
    if (lineParts.length) {
      chunks.push(lineParts.join(' ').replace(/\s+/g, ' ').trim());
    }
  }
  return chunks.join('\n\n').trim();
}

export function parsePdfFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const raw = buf.toString('latin1');
  const pageMatches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 1;

  // Try extracting readable text from uncompressed and FlateDecode streams
  const textBlocks = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  let scanned = 0;
  while ((m = streamRegex.exec(raw)) !== null && scanned < 80) {
    scanned++;
    const streamData = Buffer.from(m[1], 'latin1');
    let decoded = null;
    try {
      decoded = zlib.inflateSync(streamData).toString('latin1');
    } catch {
      // May not be FlateDecode; check if plain text stream
      if (m[1].includes('BT') && m[1].includes('ET')) {
        decoded = m[1];
      }
    }
    if (decoded && decoded.includes('BT')) {
      const txt = extractTextFromPdfStream(decoded);
      if (txt) textBlocks.push(txt);
    }
  }

  const stat = fs.statSync(filePath);
  const extractedText = textBlocks.join('\n\n---\n\n').trim();
  return {
    pageCount,
    sizeBytes: stat.size,
    extractedText,
  };
}

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

function resolveLocalImageDataUri(rawUrl, baseDir) {
  let target = String(rawUrl ?? '').trim();
  if (!target) return null;
  if (target.startsWith('<') && target.endsWith('>')) {
    target = target.slice(1, -1).trim();
  }
  if (/^(?:https?:|data:|blob:|mailto:|#|\/\/)/i.test(target)) {
    return null;
  }

  let resolvedPath = null;
  if (/^file:\/\//i.test(target)) {
    try {
      resolvedPath = fileURLToPath(target);
    } catch {
      return null;
    }
  } else {
    const cleanTarget = target.split(/[?#]/)[0];
    let decodedTarget = cleanTarget;
    try {
      decodedTarget = decodeURIComponent(cleanTarget);
    } catch {
      // Keep original if percent-encoding is invalid
    }
    const candidate = path.isAbsolute(decodedTarget)
      ? decodedTarget
      : path.resolve(baseDir, decodedTarget);
    if (fs.existsSync(candidate)) {
      resolvedPath = candidate;
    } else if (decodedTarget !== cleanTarget) {
      const rawCandidate = path.isAbsolute(cleanTarget)
        ? cleanTarget
        : path.resolve(baseDir, cleanTarget);
      if (fs.existsSync(rawCandidate)) resolvedPath = rawCandidate;
    }
  }

  if (!resolvedPath || !fs.existsSync(resolvedPath)) return null;
  try {
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) return null;
    const ext = path.extname(resolvedPath).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime) return null;
    const bytes = fs.readFileSync(resolvedPath);
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

function inlineMarkdownImages(mdText, baseDir) {
  if (!mdText || !baseDir) return mdText;
  const slots = [];
  const hold = (text) => {
    const idx = slots.length;
    slots.push(text);
    return `\u0000CODEHOLD${idx}\u0000`;
  };

  // Preserve fenced code blocks and inline code spans
  let out = String(mdText)
    .replace(/```[\s\S]*?```/g, (m) => hold(m))
    .replace(/`[^`\n]+`/g, (m) => hold(m));

  // Rewrite Markdown image syntax ![alt](<path> "title") or ![alt](path "title")
  out = out.replace(
    /!\[([^\]]*)\]\((\s*(?:<[^>]+>|[^\s)]+))(\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
    (full, alt, rawTarget, titlePart = '') => {
      const dataUri = resolveLocalImageDataUri(rawTarget, baseDir);
      if (!dataUri) return full;
      return `![${alt}](${dataUri}${titlePart || ''})`;
    },
  );

  // Rewrite raw HTML <img src="local/path.png" alt="..."> inside Markdown
  out = out.replace(
    /<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi,
    (full, before, _q, srcVal, after) => {
      const dataUri = resolveLocalImageDataUri(srcVal, baseDir);
      if (!dataUri) return full;
      const attrs = `${before} ${after}`;
      const altMatch = attrs.match(/\balt=(["'])([^"']*)\1/i);
      const alt = altMatch ? altMatch[2] : '';
      return `![${alt}](${dataUri})`;
    },
  );

  return out.replace(/\u0000CODEHOLD(\d+)\u0000/g, (_, idx) => slots[Number(idx)]);
}

function inlineHtmlImages(htmlText, baseDir) {
  if (!htmlText || !baseDir) return htmlText;
  return String(htmlText).replace(
    /(<img\b[^>]*?\bsrc=)(["'])([^"']+)\2([^>]*>)/gi,
    (full, prefix, quote, srcVal, suffix) => {
      const dataUri = resolveLocalImageDataUri(srcVal, baseDir);
      if (!dataUri) return full;
      return `${prefix}${quote}${dataUri}${quote}${suffix}`;
    },
  );
}

export function importLocalFile(filePath, overrides = {}) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  const baseName = path.basename(absPath, ext);
  const stat = fs.statSync(absPath);

  if (ext === '.pdf') {
    const pdf = parsePdfFile(absPath);
    const title = overrides.title || baseName;
    const body = pdf.extractedText
      ? pdf.extractedText
      : `PDF document (**${pdf.pageCount} page${pdf.pageCount === 1 ? '' : 's'}**, ${Math.max(1, Math.round(pdf.sizeBytes / 1024))} KB).\n\nUse **Open File** above to inspect the original PDF natively in Antigravity, or **Download** to save a copy.`;
    return {
      title,
      type: 'doc',
      format: 'pdf',
      filePath: absPath,
      pdfMeta: {
        pageCount: pdf.pageCount,
        sizeBytes: pdf.sizeBytes,
        fileName: path.basename(absPath),
      },
      markdown: body,
      sections: [],
      meta: {
        date: overrides.date || formatShortDate(stat.mtime),
        author: overrides.author || 'PDF Document',
        tag: overrides.tag || `PDF · ${pdf.pageCount}p`,
      },
    };
  }

  const rawText = fs.readFileSync(absPath, 'utf8');
  const baseDir = path.dirname(absPath);

  if (ext === '.html' || ext === '.htm') {
    const htmlWithImages = inlineHtmlImages(rawText, baseDir);
    const titleMatch = htmlWithImages.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = overrides.title || titleMatch?.[1]?.trim() || baseName;
    return {
      title,
      type: 'doc',
      format: 'html',
      filePath: absPath,
      markdown: '',
      sections: [
        {
          id: makeId('sec'),
          heading: title,
          body: '',
          visualHtml: htmlWithImages,
          visualHeight: 560,
          caption: path.basename(absPath),
        },
      ],
      meta: {
        date: overrides.date || formatShortDate(stat.mtime),
        author: overrides.author || 'HTML Document',
        tag: overrides.tag || 'HTML',
      },
    };
  }

  // .md, .markdown, .txt, or any text reading file
  const h1Match = rawText.match(/^#\s+(.+)$/m);
  const title = overrides.title || h1Match?.[1]?.trim() || baseName;
  const cleanedMd = h1Match ? rawText.replace(/^#\s+.+\r?\n?/, '').trim() : rawText.trim();
  const mdWithImages = inlineMarkdownImages(cleanedMd, baseDir);
  const format = ext === '.md' || ext === '.markdown' ? 'md' : 'doc';

  return {
    title,
    type: 'doc',
    format,
    filePath: absPath,
    markdown: mdWithImages,
    sections: [],
    meta: {
      date: overrides.date || formatShortDate(stat.mtime),
      author: overrides.author || 'Antigravity',
      tag: overrides.tag || (format === 'md' ? 'Markdown' : 'Document'),
    },
  };
}

// --- Packed HTML Bundle (__bundler/manifest) Unpacker ---
const bundleFileCache = new Map(); // absPath -> { mtimeMs, pages: Map<uuid, string> }

function decodeManifestAsset(entry) {
  const buf = Buffer.from(entry.data, 'base64');
  return entry.compressed ? zlib.gunzipSync(buf) : buf;
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

function escAttr(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function evalInScope(expr, scope) {
  try {
    const keys = Object.keys(scope);
    const vals = keys.map((k) => scope[k]);
    return new Function(...keys, `return (${expr});`)(...vals);
  } catch {
    return undefined;
  }
}

function interpolateTemplate(str, scope) {
  return str.replace(/\{\{([\s\S]+?)\}\}/g, (_, expr) => {
    const val = evalInScope(expr.trim(), scope);
    if (val === undefined || val === null || typeof val === 'function') return '';
    return escAttr(val);
  });
}

function findMatchingTagEnd(html, tagName, openEndIdx) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
  let depth = 1;
  let pos = openEndIdx;
  while (depth > 0 && pos < html.length) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const nextOpen = openRe.exec(html);
    const nextClose = closeRe.exec(html);
    if (!nextClose) return { innerEnd: html.length, afterClose: html.length };
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      pos = nextOpen.index + nextOpen[0].length;
    } else {
      depth--;
      if (depth === 0) {
        return { innerEnd: nextClose.index, afterClose: nextClose.index + nextClose[0].length };
      }
      pos = nextClose.index + nextClose[0].length;
    }
  }
  return { innerEnd: html.length, afterClose: html.length };
}

function expandDcTemplate(html, scope) {
  let out = '';
  let pos = 0;
  const tagRe = /<(sc-for|sc-if)\b([^>]*)>/gi;

  while (pos < html.length) {
    tagRe.lastIndex = pos;
    const m = tagRe.exec(html);
    if (!m) {
      out += interpolateTemplate(html.slice(pos), scope);
      break;
    }
    out += interpolateTemplate(html.slice(pos, m.index), scope);
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const openEnd = m.index + m[0].length;
    const { innerEnd, afterClose } = findMatchingTagEnd(html, tag, openEnd);
    const inner = html.slice(openEnd, innerEnd);

    if (tag === 'sc-for') {
      const listM = attrs.match(/\blist=["']\{\{([\s\S]+?)\}\}["']/i);
      const asM = attrs.match(/\bas=["']([^"']+)["']/i);
      const list = listM ? evalInScope(listM[1].trim(), scope) : [];
      const varName = asM ? asM[1].trim() : 'item';
      if (Array.isArray(list)) {
        for (let idx = 0; idx < list.length; idx++) {
          out += expandDcTemplate(inner, { ...scope, [varName]: list[idx], $index: idx });
        }
      }
    } else if (tag === 'sc-if') {
      const valM = attrs.match(/\b(?:value|cond)=["']\{\{([\s\S]+?)\}\}["']/i);
      const truthy = valM ? Boolean(evalInScope(valM[1].trim(), scope)) : false;
      if (truthy) {
        out += expandDcTemplate(inner, scope);
      }
    }
    pos = afterClose;
  }

  return out;
}

/**
 * Compiles a Claude Design <x-dc> page to 100% static, zero-eval, CSP-safe HTML/CSS
 * directly in Node so it renders instantly inside any MCP App iframe without 'unsafe-eval'.
 */
function compileXdcToStaticHtml(rawHtml) {
  const xdcStartMatch = /<x-dc(?:\s[^>]*)?>/i.exec(rawHtml);
  const xdcEndIdx = rawHtml.lastIndexOf('</x-dc>');
  if (!xdcStartMatch || xdcEndIdx < 0) return null;

  let template = rawHtml.slice(xdcStartMatch.index + xdcStartMatch[0].length, xdcEndIdx);

  // Extract <helmet> styles/meta into <head>
  let helmetHead = '';
  const helmetMatch = /<helmet\b[^>]*>([\s\S]*?)<\/helmet>/i.exec(template);
  if (helmetMatch) {
    helmetHead = helmetMatch[1]
      // Strip external Google Fonts preconnects/links blocked by CSP
      .replace(/<link\b[^>]*>/gi, '')
      // Strip @font-face blocks pointing at external https:// URLs while keeping data: fonts
      .replace(/@font-face\s*\{[^}]*https?:\/\/[^}]*\}/gi, '');
    template = template.slice(0, helmetMatch.index) + template.slice(helmetMatch.index + helmetMatch[0].length);
  }

  // Evaluate <script type="text/x-dc" data-dc-script> in Node to get renderVals()
  let renderVals = {};
  const scriptMatch = /<script\b[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/i.exec(rawHtml);
  if (scriptMatch) {
    const code = scriptMatch[1];
    let props = {};
    const propsAttr = scriptMatch[0].match(/data-props="([^"]*)"/i);
    if (propsAttr) {
      try {
        const decoded = propsAttr[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>');
        props = JSON.parse(decoded);
      } catch {
        props = {};
      }
    }
    try {
      class DCLogic {
        constructor(p = {}) {
          this.props = p;
          this.state = {};
        }
        setState(next) {
          this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) };
        }
        renderVals() {
          return {};
        }
      }
      const Comp = new Function(
        'DCLogic',
        'StreamableLogic',
        `${code}\n;return typeof Component !== 'undefined' ? Component : undefined;`,
      )(DCLogic, DCLogic);
      if (typeof Comp === 'function') {
        const inst = new Comp(props);
        if (typeof inst.renderVals === 'function') {
          renderVals = inst.renderVals() || {};
        }
      }
    } catch {
      renderVals = {};
    }
  }

  // Expand <sc-for>, <sc-if>, and {{expr}}
  let body = expandDcTemplate(template, renderVals);

  // Convert <sc-raw-table> -> <table>, etc.
  body = body.replace(/<(\/?)sc-raw-([a-z0-9-]+)/gi, '<$1$2');

  // Remove sc-camel-on-* handlers (since static HTML has no React listener) & convert sc-camel-foo-bar -> fooBar
  body = body.replace(/\s+sc-camel-on-[a-z-]+="[^"]*"/gi, '');
  body = body.replace(/\bsc-camel-([a-z0-9-]+)=/gi, (_, attr) => {
    const camel = attr.replace(/-([a-z])/g, (__, ch) => ch.toUpperCase());
    return `${camel}=`;
  });

  // Neutralize internal *.dc.html href links so clicking doesn't navigate to 404
  body = body.replace(/\bhref="[^"]*\.dc\.html[^"]*"/gi, 'href="javascript:void(0)"');

  const titleMatch = rawHtml.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = titleMatch ? titleMatch[1] : 'Screen';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escAttr(title)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  a { color: inherit; text-decoration: none; }
  button { font-family: inherit; cursor: pointer; }
</style>
${helmetHead}
</head>
<body>${body}</body>
</html>`;
}

function unpackSingleBundledHtml(rawHtml) {
  const mMatch = rawHtml.match(/<script type="__bundler\/manifest">([\s\S]*?)<\/script>/);
  const tMatch = rawHtml.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
  if (!mMatch || !tMatch) {
    return rawHtml.includes('<x-dc') ? compileXdcToStaticHtml(rawHtml) || rawHtml : rawHtml;
  }

  const manifest = JSON.parse(mMatch[1]);
  let tpl = JSON.parse(tMatch[1]);

  // If this bundled page is a Claude Design <x-dc> component, inline fonts/images and compile statically (zero eval!)
  if (tpl.includes('<x-dc')) {
    for (const [uuid, entry] of Object.entries(manifest)) {
      const mime = entry.mime || 'application/octet-stream';
      if (/javascript/i.test(mime)) continue;
      const rawBuf = decodeManifestAsset(entry);
      if (/text\/css/i.test(mime)) {
        const cssText = rawBuf.toString('utf8').replace(/<\/style/gi, '<\\/style');
        const linkRe = new RegExp(`<link\\b[^>]*\\bhref=["']${uuid}["'][^>]*>`, 'gi');
        tpl = tpl.replace(linkRe, () => `<style>${cssText}</style>`);
      } else {
        const dataUri = `data:${mime};base64,${rawBuf.toString('base64')}`;
        tpl = tpl.split(uuid).join(dataUri);
      }
    }
    const compiled = compileXdcToStaticHtml(tpl);
    if (compiled) return compiled;
  }

  const extMatch = rawHtml.match(/<script type="__bundler\/ext_resources">([\s\S]*?)<\/script>/);
  const extResources = extMatch ? JSON.parse(extMatch[1]) : [];

  const extUuidSet = new Set(extResources.map((e) => e.uuid));
  const preloadScripts = [];

  for (const ext of extResources) {
    const entry = manifest[ext.uuid];
    if (entry && /javascript/i.test(entry.mime || '')) {
      const code = decodeManifestAsset(entry).toString('utf8');
      preloadScripts.push(`<script>${escapeInlineScript(code)}</script>`);
    }
  }

  for (const [uuid, entry] of Object.entries(manifest)) {
    if (extUuidSet.has(uuid)) continue;
    const mime = entry.mime || 'application/octet-stream';
    const rawBuf = decodeManifestAsset(entry);

    if (/javascript/i.test(mime)) {
      const jsText = escapeInlineScript(rawBuf.toString('utf8'));
      const scriptTagRe = new RegExp(
        `<script\\b[^>]*\\bsrc=["']${uuid}["'][^>]*>\\s*<\\/script>`,
        'gi',
      );
      if (scriptTagRe.test(tpl)) {
        tpl = tpl.replace(scriptTagRe, () => `<script>${jsText}</script>`);
      } else {
        preloadScripts.push(`<script>${jsText}</script>`);
      }
    } else if (/text\/css/i.test(mime)) {
      const cssText = rawBuf.toString('utf8').replace(/<\/style/gi, '<\\/style');
      const linkRe = new RegExp(`<link\\b[^>]*\\bhref=["']${uuid}["'][^>]*>`, 'gi');
      tpl = tpl.replace(linkRe, () => `<style>${cssText}</style>`);
    } else {
      const dataUri = `data:${mime};base64,${rawBuf.toString('base64')}`;
      tpl = tpl.split(uuid).join(dataUri);
    }
  }

  const headInject = `<script>window.__resources={};</script>${preloadScripts.join('')}`;
  const headMatch = tpl.match(/<head[^>]*>/i);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    tpl = tpl.slice(0, idx) + headInject + tpl.slice(idx);
  } else {
    tpl = headInject + tpl;
  }

  return tpl;
}

function getBundlePagesMap(absPath) {
  const stat = fs.statSync(absPath);
  const cached = bundleFileCache.get(absPath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.pages;

  const raw = fs.readFileSync(absPath, 'utf8');
  const mMatch = raw.match(/<script type="__bundler\/manifest">([\s\S]*?)<\/script>/);
  const pMatch = raw.match(/<script type="__bundler\/page_order">([\s\S]*?)<\/script>/);
  const pages = new Map();

  if (mMatch && pMatch) {
    const manifest = JSON.parse(mMatch[1]);
    const pageOrder = JSON.parse(pMatch[1]);
    for (const key of pageOrder) {
      if (manifest[key]) {
        const innerHtml = decodeManifestAsset(manifest[key]).toString('utf8');
        pages.set(key, unpackSingleBundledHtml(innerHtml));
      }
    }
  } else if (mMatch) {
    pages.set('__single__', unpackSingleBundledHtml(raw));
  } else {
    pages.set('__single__', raw);
  }

  bundleFileCache.set(absPath, { mtimeMs: stat.mtimeMs, pages });
  return pages;
}

export function resolveCanvasFrameHtml(artifact, frameId) {
  const allGroups = [];
  if (Array.isArray(artifact.pages) && artifact.pages.length) {
    for (const p of artifact.pages) {
      if (Array.isArray(p.groups)) allGroups.push(...p.groups);
    }
  }
  if (Array.isArray(artifact.groups)) {
    allGroups.push(...artifact.groups);
  }
  for (const g of allGroups) {
    const f = (g.frames || []).find((fr) => fr.id === frameId);
    if (!f) continue;
    if (f.html) return f.html;
    if (artifact.sourceFilePath && f.bundleKey && fs.existsSync(artifact.sourceFilePath)) {
      const pages = getBundlePagesMap(artifact.sourceFilePath);
      return pages.get(f.bundleKey) || '';
    }
    return '';
  }
  return '';
}

export function importLocalCanvasFile(filePath, overrides = {}) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const ext = path.extname(absPath);
  const baseName = path.basename(absPath, ext);
  const titleMatch = raw.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = overrides.title || titleMatch?.[1]?.trim() || baseName;

  const mMatch = raw.match(/<script type="__bundler\/manifest">([\s\S]*?)<\/script>/);
  const tMatch = raw.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
  const pMatch = raw.match(/<script type="__bundler\/page_order">([\s\S]*?)<\/script>/);

  if (mMatch && tMatch && pMatch) {
    // Multi-board packed HTML export (e.g. Claude Design)
    const tpl = JSON.parse(tMatch[1]);
    const pageOrder = JSON.parse(pMatch[1]);

    // Parse board titles & dimensions from template iframes
    const metaByKey = new Map();
    const boardRe =
      /<section\b[^>]*>[\s\S]*?<h2[^>]*>([^<]*)<\/h2>[\s\S]*?<iframe\b([^>]*)>[\s\S]*?<\/section>/gi;
    let bm;
    while ((bm = boardRe.exec(tpl)) !== null) {
      const heading = bm[1].trim();
      const attrs = bm[2];
      const srcM = attrs.match(/src=["']about:blank#([0-9a-f-]+)["']/i);
      if (!srcM) continue;
      const wM = attrs.match(/width=["']?(\d+)/i);
      const hM = attrs.match(/height=["']?(\d+)/i);
      const tM = attrs.match(/title=["']([^"']+)["']/i);
      metaByKey.set(srcM[1], {
        title: heading || tM?.[1] || 'Screen',
        width: wM ? Number(wM[1]) : 1280,
        height: hM ? Number(hM[1]) : 800,
      });
    }

    // Group frames cleanly (split ", top bar" variants into their own group if present)
    const primaryFrames = [];
    const variantGroups = new Map();
    for (const key of pageOrder) {
      const info = metaByKey.get(key) || { title: 'Screen', width: 1280, height: 800 };
      const frameObj = {
        id: `frm_${key.slice(0, 8)}`,
        title: info.title,
        width: info.width,
        height: info.height,
        bundleKey: key,
        lazyHtml: true,
        html: '',
        notes: '',
      };
      const commaIdx = info.title.indexOf(',');
      if (commaIdx > 0) {
        const variantRaw = info.title.slice(commaIdx + 1).trim();
        const variantTitle = variantRaw.charAt(0).toUpperCase() + variantRaw.slice(1) + ' version';
        if (!variantGroups.has(variantTitle)) variantGroups.set(variantTitle, []);
        variantGroups.get(variantTitle).push(frameObj);
      } else {
        primaryFrames.push(frameObj);
      }
    }

    const groups = [];
    if (primaryFrames.length) {
      groups.push({ id: makeId('grp'), title: 'Desktop app', frames: primaryFrames });
    }
    for (const [gTitle, frames] of variantGroups.entries()) {
      groups.push({ id: makeId('grp'), title: gTitle, frames });
    }

    // Warm unpack cache once right now
    getBundlePagesMap(absPath);

    return {
      title,
      sourceFilePath: absPath,
      groups,
    };
  }

  // Single-page HTML or single-page packed bundle
  const unpacked = mMatch ? unpackSingleBundledHtml(raw) : raw;
  const tooHeavyInline = unpacked.length > 150_000;
  if (tooHeavyInline) getBundlePagesMap(absPath);

  return {
    title,
    sourceFilePath: absPath,
    groups: [
      {
        id: makeId('grp'),
        title: 'Screens',
        frames: [
          {
            id: makeId('frm'),
            title,
            width: 1280,
            height: 800,
            bundleKey: tooHeavyInline ? '__single__' : undefined,
            lazyHtml: tooHeavyInline,
            html: tooHeavyInline ? '' : unpacked,
            notes: '',
          },
        ],
      },
    ],
  };
}

export function makeEsperLink(artifactOrId, type = 'canvas') {
  if (typeof artifactOrId === 'object' && artifactOrId) {
    const t = artifactOrId.type === 'doc' ? 'doc' : 'canvas';
    return `esper://${t}/${artifactOrId.id}`;
  }
  const t = type === 'doc' ? 'doc' : 'canvas';
  return `esper://${t}/${artifactOrId}`;
}

export function parseEsperLink(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const uriMatch = raw.match(/esper:\/\/(?:(canvas|doc)\/)?([a-zA-Z0-9_-]+)/i);
  if (uriMatch) {
    return {
      typeHint: uriMatch[1] ? uriMatch[1].toLowerCase() : null,
      id: uriMatch[2],
    };
  }
  const idMatch = raw.match(/^([a-zA-Z0-9_-]{4,80})$/);
  if (idMatch) {
    return { typeHint: null, id: idMatch[1] };
  }
  return null;
}

export function buildPortableEsperBundle(artifact) {
  const clone = JSON.parse(JSON.stringify(artifact));
  if (clone.type === 'canvas') {
    const resolveGroups = (groups) =>
      (groups || []).map((g) => ({
        id: g.id || makeId('grp'),
        title: g.title || 'Screens',
        frames: (g.frames || []).map((f) => ({
          id: f.id || makeId('frm'),
          title: f.title || 'Screen',
          width: f.width || 960,
          height: f.height || 600,
          html: resolveCanvasFrameHtml(artifact, f.id) || f.html || '',
          notes: f.notes || '',
        })),
      }));
    clone.groups = resolveGroups(clone.groups);
    if (Array.isArray(clone.pages) && clone.pages.length) {
      clone.pages = clone.pages.map((pg) => ({
        id: pg.id || makeId('page'),
        title: pg.title || 'Page 1',
        groups: resolveGroups(pg.groups),
      }));
    }
    delete clone.sourceFilePath;
  } else {
    delete clone.filePath;
  }
  return {
    esperVersion: 1,
    exportedAt: nowIso(),
    shareLink: makeEsperLink(clone),
    artifact: clone,
  };
}

export function parsePortableEsperBundle(rawInput) {
  const parsed = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  const art = parsed?.artifact && typeof parsed.artifact === 'object' ? parsed.artifact : parsed;
  if (!art || (art.type !== 'canvas' && art.type !== 'doc')) {
    throw new Error('Invalid .esper.json bundle: missing canvas or doc artifact');
  }
  const iso = nowIso();
  const type = art.type === 'doc' ? 'doc' : 'canvas';
  if (type === 'doc') {
    return {
      id: makeId('doc'),
      title: String(art.title || 'Imported doc'),
      type: 'doc',
      format: art.format || 'doc',
      openInCanvas: false,
      starred: false,
      createdAt: iso,
      updatedAt: iso,
      filePath: null,
      pdfMeta: art.pdfMeta || null,
      meta: {
        date: art.meta?.date || formatShortDate(),
        author: art.meta?.author || 'Shared Esper',
        tag: art.meta?.tag || 'Shared',
      },
      markdown: typeof art.markdown === 'string' ? art.markdown : '',
      sections: Array.isArray(art.sections) ? art.sections : [],
    };
  }
  return {
    id: makeId('canvas'),
    title: String(art.title || 'Imported design'),
    type: 'canvas',
    format: 'canvas',
    openInCanvas: false,
    starred: false,
    createdAt: iso,
    updatedAt: iso,
    sourceFilePath: null,
    groups: Array.isArray(art.groups) ? art.groups : [],
    pages: Array.isArray(art.pages) ? art.pages : undefined,
    activePageId: art.activePageId || undefined,
  };
}

function defaultStore() {
  return {
    version: 4,
    activeArtifactId: null,
    artifacts: [],
  };
}

export class ArtifactStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'artifacts.json');
    this._cache = null;
    this._mtimeMs = 0;
    fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this.save(defaultStore());
    }
  }

  load() {
    try {
      const stat = fs.statSync(this.filePath);
      if (this._cache && stat.mtimeMs === this._mtimeMs) {
        return this._cache;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.artifacts)) {
        const fresh = defaultStore();
        this.save(fresh);
        return fresh;
      }
      this._cache = parsed;
      this._mtimeMs = stat.mtimeMs;
      return parsed;
    } catch {
      const fresh = defaultStore();
      this.save(fresh);
      return fresh;
    }
  }

  save(data) {
    const json = JSON.stringify(data);
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Fallback on Windows if rename collides with AV/indexer
      fs.writeFileSync(this.filePath, json, 'utf8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup
      }
    }
    try {
      this._mtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this._mtimeMs = Date.now();
    }
    this._cache = data;
    return data;
  }

  buildIndex(data, { includeThumbs = false } = {}) {
    return (data.artifacts || []).map((a) => {
      const base = {
        id: a.id,
        title: a.title,
        type: a.type,
        format: a.format || (a.type === 'canvas' ? 'canvas' : 'doc'),
        shareLink: makeEsperLink(a),
        openInCanvas: Boolean(a.openInCanvas),
        starred: Boolean(a.starred),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        meta: a.meta || null,
        filePath: a.filePath || null,
        pdfMeta: a.pdfMeta || null,
      };

      if (a.type === 'doc') {
        const firstSec = a.sections?.[0];
        const rawBody = a.markdown || firstSec?.body || '';
        const excerpt = rawBody.replace(/[#*`>_[\]()-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
        base.count = a.sections?.length || (a.markdown ? 1 : 0);
        base.excerpt = excerpt;
        if (includeThumbs && firstSec?.visualHtml && firstSec.visualHtml.length <= 24_000) {
          base.thumbVisualHtml = firstSec.visualHtml;
        }
      } else {
        const allFrames = [];
        for (const g of a.groups || []) {
          for (const f of g.frames || []) {
            allFrames.push(f);
          }
        }
        base.count = allFrames.length;
        base.groupCount = a.groups?.length || 0;
        if (includeThumbs) {
          // Include up to 4 frames for crisp miniature board preview (keep total payload tight)
          let budget = 42_000;
          const previewFrames = [];
          for (const f of allFrames.slice(0, 4)) {
            const html = f.html || '';
            const isLazy = Boolean(f.lazyHtml && !html);
            if (isLazy || html.length <= budget || previewFrames.length === 0) {
              previewFrames.push({
                id: f.id,
                title: f.title,
                width: f.width || 960,
                height: f.height || 600,
                lazyHtml: isLazy,
                html: !isLazy && html.length <= 36_000 ? html : '',
              });
              budget -= html.length;
            }
          }
          base.previewFrames = previewFrames;
        }
      }
      return base;
    });
  }

  summarize(data) {
    return {
      activeArtifactId: data.activeArtifactId,
      total: data.artifacts.length,
      openCount: data.artifacts.filter((a) => a.openInCanvas).length,
      artifacts: this.buildIndex(data, { includeThumbs: false }),
    };
  }
}
