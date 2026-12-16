import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeFileName(name, fallback = 'artifact') {
  const cleaned = String(name || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

export function findHeadlessBrowser() {
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      localAppData ? path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function formatInlineMd(raw) {
  const codeSlots = [];
  let s = String(raw ?? '').replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${escHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  s = escHtml(s);
  s = s.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__(.+?)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
  s = s.replace(
    /!\[([^\]]*)\]\(\s*(?:&lt;(https?:\/\/[^&\s)]+|data:image\/[^&\s)]+)&gt;|(https?:\/\/[^\s)]+|data:image\/[^\s)]+))(?:\s+(?:&quot;([^&]*)&quot;|'([^']*)'))?\s*\)/g,
    (_, alt, bracketUrl, plainUrl, dqTitle, sqTitle) => {
      const url = bracketUrl || plainUrl;
      const title = dqTitle ?? sqTitle;
      const titleAttr = title ? ` title="${title}"` : '';
      return `<img class="md-img" src="${url}" alt="${alt}"${titleAttr} style="max-width:100%;border-radius:8px;display:block;margin:12px 0;" />`;
    },
  );
  s = s.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, label, url) => `<a href="${url}">${label}</a>`,
  );
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)]);
  return s;
}

function renderMdToHtml(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let listType = null;
  let inCode = false;
  let codeLines = [];

  const closeList = () => {
    if (listType) {
      html += `</${listType}>`;
      listType = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    if (line.startsWith('```')) {
      if (!inCode) {
        closeList();
        inCode = true;
        codeLines = [];
      } else {
        html += `<pre><code>${escHtml(codeLines.join('\n'))}</code></pre>`;
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(raw);
      continue;
    }
    if (!line) {
      closeList();
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      closeList();
      html += '<hr />';
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeList();
      const lvl = Math.min(4, hMatch[1].length + 1);
      html += `<h${lvl}>${formatInlineMd(hMatch[2].trim())}</h${lvl}>`;
      continue;
    }
    const ulMatch = line.match(/^[-*+]\s+(.+)$/);
    if (ulMatch) {
      if (listType !== 'ul') {
        closeList();
        html += '<ul>';
        listType = 'ul';
      }
      html += `<li>${formatInlineMd(ulMatch[1])}</li>`;
      continue;
    }
    const olMatch = line.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (listType !== 'ol') {
        closeList();
        html += '<ol>';
        listType = 'ol';
      }
      html += `<li>${formatInlineMd(olMatch[1])}</li>`;
      continue;
    }
    if (line.startsWith('> ')) {
      closeList();
      html += `<blockquote>${formatInlineMd(line.slice(2))}</blockquote>`;
      continue;
    }
    closeList();
    html += `<p>${formatInlineMd(line)}</p>`;
  }

  if (inCode) html += `<pre><code>${escHtml(codeLines.join('\n'))}</code></pre>`;
  closeList();
  return html;
}

function getFullHtmlDocSource(art) {
  if (!art || art.type !== 'doc') return null;
  const sections = art.sections || [];
  const hasRawMd = Boolean(art.markdown && art.markdown.trim());
  if (art.format === 'html' && sections.length >= 1 && sections[0]?.visualHtml) {
    return sections[0].visualHtml;
  }
  if (!hasRawMd && sections.length === 1 && sections[0]?.visualHtml && !(sections[0].body || '').trim()) {
    return sections[0].visualHtml;
  }
  return null;
}

function htmlToPlainMarkdown(html) {
  let body = String(html || '');
  const bodyMatch = body.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) body = bodyMatch[1];
  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n\n')
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n---\n\n')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return body;
}

function injectPrintColorCss(rawHtml) {
  const printStyle =
    '<style>@media print { * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; } }</style>';
  if (/<\/head>/i.test(rawHtml)) {
    return rawHtml.replace(/<\/head>/i, `${printStyle}</head>`);
  }
  return printStyle + rawHtml;
}

function buildDocStandaloneHtml(art, { forPrint = false } = {}) {
  const rawHtmlDoc = getFullHtmlDocSource(art);
  if (rawHtmlDoc) {
    return forPrint ? injectPrintColorCss(rawHtmlDoc) : rawHtmlDoc;
  }

  const bodyParts = [];
  if (art.markdown) {
    bodyParts.push(`<div class="md-body">${renderMdToHtml(art.markdown)}</div>`);
  }
  for (const s of art.sections || []) {
    const visualBlock = s.visualHtml
      ? `<div class="visual-box"><iframe style="width:100%;height:${s.visualHeight || 280}px;border:none;display:block" srcdoc="${escHtml(s.visualHtml)}"></iframe></div>`
      : '';
    bodyParts.push(
      `<section class="doc-sec">${s.heading ? `<h2>${escHtml(s.heading)}</h2>` : ''}<div class="md-body">${renderMdToHtml(s.body || '')}</div>${visualBlock}</section>`,
    );
  }

  const metaLine = [art.meta?.date, art.meta?.author].filter(Boolean).join(' · ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(art.title)}</title>
  <style>
    @page { margin: 18mm 16mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body {
      max-width: 740px;
      margin: ${forPrint ? '0 auto' : '48px auto'};
      padding: ${forPrint ? '0' : '0 24px 64px'};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #18181b;
      background: #ffffff;
      line-height: 1.68;
      font-size: 14px;
    }
    h1 { font-family: Georgia, "Times New Roman", serif; font-size: 32px; font-weight: 500; margin: 0 0 8px; letter-spacing: -0.02em; }
    .meta { color: #71717a; font-size: 13px; margin: 0 0 32px; }
    h2 { font-family: Georgia, "Times New Roman", serif; font-size: 21px; font-weight: 500; margin: 28px 0 10px; }
    h3 { font-family: Georgia, "Times New Roman", serif; font-size: 17px; font-weight: 500; margin: 20px 0 8px; }
    p { margin: 0 0 12px; color: #27272a; }
    ul, ol { padding-left: 22px; margin: 0 0 14px; }
    li { margin-bottom: 5px; }
    code { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; background: #f4f4f5; padding: 1px 5px; border-radius: 4px; }
    pre { background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 8px; padding: 12px 14px; overflow-x: auto; }
    pre code { background: none; padding: 0; }
    blockquote { border-left: 3px solid #3b82f6; margin: 14px 0; padding: 2px 0 2px 14px; color: #52525b; }
    hr { border: none; border-top: 1px solid #e4e4e7; margin: 24px 0; }
    .doc-sec { margin-bottom: 28px; }
    .visual-box { margin-top: 14px; border: 1px solid #e4e4e7; border-radius: 10px; overflow: hidden; }
  </style>
</head>
<body>
  <h1>${escHtml(art.title)}</h1>
  ${metaLine ? `<p class="meta">${escHtml(metaLine)}</p>` : ''}
  ${bodyParts.join('')}
</body>
</html>`;
}

function getAllCanvasPages(art) {
  if (Array.isArray(art.pages) && art.pages.length) return art.pages;
  return [{ id: 'page_1', title: 'Page 1', groups: art.groups || [] }];
}

function findCanvasFrame(art, frameId) {
  for (const pg of getAllCanvasPages(art)) {
    for (const g of pg.groups || []) {
      const f = (g.frames || []).find((x) => x.id === frameId);
      if (f) return { page: pg, group: g, frame: f };
    }
  }
  return null;
}

function getActiveCanvasFrames(art) {
  const pages = getAllCanvasPages(art);
  const activePage = pages.find((p) => p.id === art.activePageId) || pages[0];
  const list = [];
  for (const g of activePage?.groups || []) {
    for (const f of g.frames || []) {
      list.push({ group: g, frame: f });
    }
  }
  return { activePage, frames: list };
}

function buildCanvasBoardHtml(art, resolveFrameHtml) {
  const allPages = getAllCanvasPages(art);
  const pagesHtml = allPages
    .map((pg) => {
      const groupsHtml = (pg.groups || [])
        .map(
          (g) => `<section style="margin-bottom:44px">
            <h2 style="font-size:18px;font-weight:600;margin:0 0 16px;color:#f4f4f5">${escHtml(g.title)}</h2>
            <div style="display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start">${(g.frames || [])
              .map((f) => {
                const frameHtml = resolveFrameHtml(art, f.id) || f.html || '';
                const vw = f.width || 960;
                const vh = f.height || 600;
                const displayW = Math.min(vw, 640);
                const scale = displayW / vw;
                const displayH = Math.round(vh * scale);
                return `<div>
                  <div style="font-size:12px;color:#a1a1aa;margin-bottom:6px">${escHtml(f.title)} (${vw}×${vh})</div>
                  <div style="width:${displayW}px;height:${displayH}px;overflow:hidden;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:#fff">
                    <iframe style="width:${vw}px;height:${vh}px;transform:scale(${scale});transform-origin:0 0;border:none;display:block" srcdoc="${escHtml(frameHtml)}"></iframe>
                  </div>
                </div>`;
              })
              .join('')}</div>
          </section>`,
        )
        .join('');
      return allPages.length > 1
        ? `<div style="margin-bottom:56px"><h2 style="font-size:20px;color:#a1a1aa;margin:0 0 20px">${escHtml(pg.title)}</h2>${groupsHtml}</div>`
        : groupsHtml;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(art.title)}</title>
  <style>*{box-sizing:border-box}body{margin:0;padding:36px;background:#121213;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}</style>
</head>
<body>
  <h1 style="font-size:24px;margin:0 0 28px;font-weight:600">${escHtml(art.title)}</h1>
  ${pagesHtml}
</body>
</html>`;
}

function runHeadlessCapture(args, tmpHtmlPath, outPath) {
  const browser = findHeadlessBrowser();
  if (!browser) {
    throw new Error('Headless Edge or Chrome not found on this machine for PDF/PNG rendering.');
  }
  const userDataDir = path.join(os.tmpdir(), `esper-chrome-${crypto.randomBytes(4).toString('hex')}`);
  try {
    execFileSync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-extensions',
        '--disable-background-networking',
        `--user-data-dir=${userDataDir}`,
        ...args,
        pathToFileURL(tmpHtmlPath).href,
      ],
      { timeout: 30000, stdio: 'pipe' },
    );
  } finally {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp profile cleanup errors
    }
  }
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    throw new Error('Browser finished but did not produce an output file.');
  }
}

export function exportArtifactToDownloads(art, { format = 'html', frameId = null, resolveFrameHtml }) {
  const downloadsDir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const safeName = sanitizeFileName(art.title, 'artifact');

  if (art.type === 'doc') {
    if (format === 'md') {
      const fileName = `${safeName}.md`;
      const outPath = path.join(downloadsDir, fileName);
      const rawHtmlDoc = getFullHtmlDocSource(art);
      let outContent;
      if (rawHtmlDoc) {
        outContent = htmlToPlainMarkdown(rawHtmlDoc) + '\n';
        if (!outContent.startsWith('# ')) {
          outContent = `# ${art.title}\n\n${outContent}`;
        }
      } else {
        const parts = [`# ${art.title}`];
        if (art.meta?.date || art.meta?.author) {
          parts.push(`_${[art.meta?.date, art.meta?.author].filter(Boolean).join(' · ')}_`);
        }
        if (art.markdown) parts.push(art.markdown);
        for (const s of art.sections || []) {
          parts.push(`## ${s.heading}\n\n${s.body || ''}`);
        }
        outContent = parts.join('\n\n').trim() + '\n';
      }
      fs.writeFileSync(outPath, outContent, 'utf8');
      return { savedPath: outPath, fileName, format: 'md' };
    }

    if (format === 'pdf') {
      const fileName = `${safeName}.pdf`;
      const outPath = path.join(downloadsDir, fileName);

      // If this doc is an imported PDF on disk, copy the original PDF directly.
      if (art.format === 'pdf' && art.filePath && fs.existsSync(art.filePath)) {
        fs.copyFileSync(art.filePath, outPath);
        return { savedPath: outPath, fileName, format: 'pdf' };
      }

      const tmpHtml = path.join(os.tmpdir(), `esper-doc-${crypto.randomBytes(4).toString('hex')}.html`);
      try {
        const html = buildDocStandaloneHtml(art, { forPrint: true });
        fs.writeFileSync(tmpHtml, html, 'utf8');
        runHeadlessCapture(
          ['--print-to-pdf-no-header', `--print-to-pdf=${outPath}`],
          tmpHtml,
          outPath,
        );
      } finally {
        try {
          fs.unlinkSync(tmpHtml);
        } catch {
          // ignore
        }
      }
      return { savedPath: outPath, fileName, format: 'pdf' };
    }

    // Default doc format: html
    const fileName = `${safeName}.html`;
    const outPath = path.join(downloadsDir, fileName);
    const html = buildDocStandaloneHtml(art, { forPrint: false });
    fs.writeFileSync(outPath, html, 'utf8');
    return { savedPath: outPath, fileName, format: 'html' };
  }

  // --- Canvas Export (png | html) ---
  if (format === 'png') {
    const { frames } = getActiveCanvasFrames(art);
    const chosen = frameId
      ? findCanvasFrame(art, frameId)
      : frames.length === 1
        ? frames[0]
        : null;

    const tmpHtml = path.join(os.tmpdir(), `esper-canvas-${crypto.randomBytes(4).toString('hex')}.html`);

    if (chosen) {
      const f = chosen.frame;
      const frameHtml = resolveFrameHtml(art, f.id) || f.html || '';
      const w = Math.max(320, Math.min(2400, Number(f.width) || 960));
      const h = Math.max(240, Math.min(2400, Number(f.height) || 600));
      const suffix = frames.length > 1 ? ` - ${sanitizeFileName(f.title, 'frame')}` : '';
      const fileName = `${safeName}${suffix}.png`;
      const outPath = path.join(downloadsDir, fileName);
      try {
        fs.writeFileSync(tmpHtml, frameHtml, 'utf8');
        runHeadlessCapture(
          [
            '--hide-scrollbars',
            '--force-device-scale-factor=2',
            `--window-size=${w},${h}`,
            `--screenshot=${outPath}`,
          ],
          tmpHtml,
          outPath,
        );
      } finally {
        try {
          fs.unlinkSync(tmpHtml);
        } catch {
          // ignore
        }
      }
      return { savedPath: outPath, fileName, format: 'png' };
    }

    // Multi-frame full canvas PNG sheet
    const fileName = `${safeName}.png`;
    const outPath = path.join(downloadsDir, fileName);
    const cols = Math.min(2, Math.max(1, frames.length));
    const cardW = 640;
    const gap = 28;
    const pad = 40;
    const sheetW = pad * 2 + cols * cardW + (cols - 1) * gap;
    const rows = Math.max(1, Math.ceil(frames.length / cols));
    let estH = 120;
    for (let r = 0; r < rows; r++) {
      let rowMax = 360;
      for (let c = 0; c < cols; c++) {
        const item = frames[r * cols + c];
        if (!item) continue;
        const vw = item.frame.width || 960;
        const vh = item.frame.height || 600;
        const scaledH = Math.round((vh * cardW) / vw) + 34;
        if (scaledH > rowMax) rowMax = scaledH;
      }
      estH += rowMax + gap;
    }
    const sheetH = Math.max(600, Math.min(4800, estH + pad));

    const cardsHtml = frames
      .map(({ group, frame: f }) => {
        const frameHtml = resolveFrameHtml(art, f.id) || f.html || '';
        const vw = f.width || 960;
        const vh = f.height || 600;
        const scale = cardW / vw;
        const displayH = Math.round(vh * scale);
        return `<div>
          <div style="font-size:12px;color:#a1a1aa;margin-bottom:7px">${escHtml(group.title)} · <strong style="color:#f4f4f5">${escHtml(f.title)}</strong> (${vw}×${vh})</div>
          <div style="width:${cardW}px;height:${displayH}px;overflow:hidden;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:#fff">
            <iframe style="width:${vw}px;height:${vh}px;transform:scale(${scale});transform-origin:0 0;border:none;display:block" srcdoc="${escHtml(frameHtml)}"></iframe>
          </div>
        </div>`;
      })
      .join('');

    const sheetHtml = `<!doctype html>
<html><head><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;padding:${pad}px;background:#121213;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}</style></head>
<body>
  <h1 style="font-size:22px;font-weight:600;margin:0 0 24px">${escHtml(art.title)}</h1>
  <div style="display:grid;grid-template-columns:repeat(${cols},${cardW}px);gap:${gap}px;align-items:start">${cardsHtml}</div>
</body></html>`;

    try {
      fs.writeFileSync(tmpHtml, sheetHtml, 'utf8');
      runHeadlessCapture(
        [
          '--hide-scrollbars',
          '--force-device-scale-factor=2',
          `--window-size=${sheetW},${sheetH}`,
          `--screenshot=${outPath}`,
        ],
        tmpHtml,
        outPath,
      );
    } finally {
      try {
        fs.unlinkSync(tmpHtml);
      } catch {
        // ignore
      }
    }
    return { savedPath: outPath, fileName, format: 'png' };
  }

  // Canvas HTML export (single selected frame or full board)
  if (frameId) {
    const chosen = findCanvasFrame(art, frameId);
    if (chosen) {
      const f = chosen.frame;
      const frameHtml = resolveFrameHtml(art, f.id) || f.html || '';
      const fileName = `${safeName} - ${sanitizeFileName(f.title, 'frame')}.html`;
      const outPath = path.join(downloadsDir, fileName);
      fs.writeFileSync(outPath, frameHtml, 'utf8');
      return { savedPath: outPath, fileName, format: 'html' };
    }
  }

  const fileName = `${safeName}.html`;
  const outPath = path.join(downloadsDir, fileName);
  const html = buildCanvasBoardHtml(art, resolveFrameHtml);
  fs.writeFileSync(outPath, html, 'utf8');
  return { savedPath: outPath, fileName, format: 'html' };
}
