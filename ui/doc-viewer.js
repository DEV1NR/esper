import { ICONS, esc, renderMarkdown } from './shared.js';

export function getFullHtmlDocSource(artifact) {
  if (!artifact || artifact.type !== 'doc') return null;
  const sections = artifact.sections || [];
  const hasRawMd = Boolean(artifact.markdown && artifact.markdown.trim());
  if (artifact.format === 'html' && sections.length >= 1 && sections[0]?.visualHtml) {
    return sections[0].visualHtml;
  }
  if (!hasRawMd && sections.length === 1 && sections[0]?.visualHtml && !(sections[0].body || '').trim()) {
    return sections[0].visualHtml;
  }
  return null;
}

/**
 * Renders an editorial dark-mode reading document (Image 2 style) with:
 * - Left minimal vertical outline ticks (major for H2/section, minor for H3)
 * - Serif title + calendar date pill + author pill
 * - Full Markdown support (raw `markdown` and/or structured `sections` + `visualHtml`)
 * - Full-bleed straight fullscreen rendering for standalone HTML documents
 * - PDF metadata bar with native open & download buttons
 * - Clean edit mode with debounced saving
 */
export function buildDocMarkup(artifact, { editMode = false } = {}) {
  const sections = artifact.sections || [];
  const hasRawMd = Boolean(artifact.markdown && artifact.markdown.trim());
  const fullHtmlSource = getFullHtmlDocSource(artifact);

  if (editMode) {
    if (fullHtmlSource !== null) {
      return `
        <div class="doc-shell" id="doc-shell">
          <div class="doc-container">
            <div class="edit-field">
              <label class="edit-label">DOCUMENT TITLE</label>
              <input class="edit-input edit-title-input" id="doc-title-input" value="${esc(artifact.title)}" />
            </div>
            <div class="edit-field">
              <label class="edit-label">HTML SOURCE</label>
              <textarea class="edit-textarea edit-md-area" id="doc-raw-html-input" placeholder="Write HTML...">${esc(fullHtmlSource)}</textarea>
            </div>
          </div>
        </div>`;
    }

    if (hasRawMd && !sections.length) {
      return `
        <div class="doc-shell" id="doc-shell">
          <div class="doc-container">
            <div class="edit-field">
              <label class="edit-label">DOCUMENT TITLE</label>
              <input class="edit-input edit-title-input" id="doc-title-input" value="${esc(artifact.title)}" />
            </div>
            <div class="edit-field">
              <label class="edit-label">MARKDOWN CONTENT</label>
              <textarea class="edit-textarea edit-md-area" id="doc-raw-md-input" placeholder="Write Markdown...">${esc(artifact.markdown || '')}</textarea>
            </div>
          </div>
        </div>`;
    }

    const editors = sections
      .map(
        (s, idx) => `
        <div class="edit-section-box" data-sec-idx="${idx}">
          <div style="display:flex;gap:8px;align-items:center">
            <input class="edit-input sec-heading-input" data-sec-idx="${idx}" value="${esc(s.heading)}" placeholder="Section heading" />
            <button class="icon-btn sec-del-btn" data-sec-idx="${idx}" title="Delete section">${ICONS.close}</button>
          </div>
          <textarea class="edit-textarea sec-body-input" data-sec-idx="${idx}" placeholder="Markdown body...">${esc(s.body)}</textarea>
          <input class="edit-input sec-caption-input" data-sec-idx="${idx}" value="${esc(s.caption || '')}" placeholder="Optional visual caption" />
        </div>`,
      )
      .join('');

    return `
      <div class="doc-shell" id="doc-shell">
        <div class="doc-container">
          <div class="edit-field">
            <label class="edit-label">DOCUMENT TITLE</label>
            <input class="edit-input edit-title-input" id="doc-title-input" value="${esc(artifact.title)}" />
          </div>
          ${editors}
          <button class="btn-secondary" id="btn-add-section">+ Add section</button>
        </div>
      </div>`;
  }

  if (fullHtmlSource !== null) {
    return {
      outlineItems: [],
      isFullHtml: true,
      html: `
        <div class="doc-fullscreen-html" id="doc-shell">
          <iframe class="doc-fullscreen-iframe" srcdoc="${esc(fullHtmlSource)}" sandbox="allow-scripts"></iframe>
        </div>`,
    };
  }

  const outlineItems = [];
  let contentHtml = '';

  if (artifact.format === 'pdf') {
    const sizeKb = artifact.pdfMeta?.sizeBytes
      ? `${Math.max(1, Math.round(artifact.pdfMeta.sizeBytes / 1024))} KB`
      : '';
    const pages = artifact.pdfMeta?.pageCount
      ? `${artifact.pdfMeta.pageCount} page${artifact.pdfMeta.pageCount === 1 ? '' : 's'}`
      : 'PDF';
    contentHtml += `
      <div class="pdf-banner">
        <div class="pdf-banner-info">
          <span class="pdf-badge">PDF</span>
          <span class="pdf-meta-text">${esc(artifact.pdfMeta?.fileName || artifact.title)} · ${esc(pages)}${sizeKb ? ` · ${sizeKb}` : ''}</span>
        </div>
        <div class="pdf-banner-actions">
          ${artifact.filePath ? `<button class="btn-secondary" id="btn-open-native-file">${ICONS.openExt} Open File</button>` : ''}
          ${artifact.filePath ? `<button class="btn-secondary" id="btn-download-pdf">${ICONS.download} Download</button>` : ''}
        </div>
      </div>`;
  }

  if (hasRawMd) {
    const mdHtml = renderMarkdown(artifact.markdown, {
      headingPrefix: 'md',
      headingsOut: outlineItems,
    });
    contentHtml += `<div class="doc-markdown doc-markdown-raw">${mdHtml}</div>`;
  }

  if (sections.length) {
    contentHtml += sections
      .map((s) => {
        const secId = `sec-${s.id}`;
        outlineItems.push({ id: secId, level: 2, text: s.heading });
        const subHeadings = [];
        const bodyHtml = renderMarkdown(s.body, {
          headingPrefix: `sub-${s.id}`,
          headingsOut: subHeadings,
        });
        for (const sh of subHeadings) {
          outlineItems.push({ id: sh.id, level: Math.max(3, sh.level), text: sh.text });
        }

        const visual = s.visualHtml
          ? `
          <div class="doc-visual-card">
            <button class="visual-expand-fab doc-expand-btn" data-sec-id="${esc(s.id)}" title="Fullscreen">${ICONS.expand}</button>
            <iframe srcdoc="${esc(s.visualHtml)}" style="height:${s.visualHeight || 280}px" sandbox="allow-scripts"></iframe>
            ${s.caption ? `<div class="doc-visual-caption"><span>${esc(s.caption)}</span></div>` : ''}
          </div>`
          : '';

        return `
          <section class="doc-section" id="${esc(secId)}">
            ${s.heading ? `<h2 class="doc-section-heading">${esc(s.heading)}</h2>` : ''}
            <div class="doc-markdown">${bodyHtml}</div>
            ${visual}
          </section>`;
      })
      .join('');
  }

  const outlineHtml = outlineItems.length > 1
    ? `<nav class="doc-outline" id="doc-outline" aria-label="Document outline">
        ${outlineItems
          .map(
            (item, i) => `
          <button class="outline-tick ${item.level >= 3 ? 'minor' : 'major'} ${i === 0 ? 'active' : ''}" data-scroll-target="${esc(item.id)}" title="${esc(item.text)}">
            <span class="outline-bar"></span>
            <span class="outline-label">${esc(item.text)}</span>
          </button>`,
          )
          .join('')}
      </nav>`
    : '';

  const dateText = artifact.meta?.date || '';
  const authorText = artifact.meta?.author || '';
  const formatBadge =
    artifact.format && artifact.format !== 'doc'
      ? `<span class="doc-meta-pill doc-format-pill">${esc(artifact.format.toUpperCase())}</span>`
      : '';

  return {
    outlineItems,
    html: `
      <div class="doc-shell" id="doc-shell">
        ${outlineHtml}
        <article class="doc-container">
          <header class="doc-header">
            <h1 class="doc-title">${esc(artifact.title)}</h1>
            <div class="doc-meta">
              ${dateText ? `<span class="doc-meta-pill">${ICONS.calendar}<span>${esc(dateText)}</span></span>` : ''}
              ${dateText && authorText ? `<span class="doc-meta-dot">·</span>` : ''}
              ${authorText ? `<span class="doc-meta-pill">${esc(authorText)}</span>` : ''}
              ${formatBadge}
            </div>
          </header>
          ${contentHtml || '<p class="doc-empty-note">Empty document.</p>'}
        </article>
      </div>`,
  };
}

/**
 * Binds scroll-spy outline ruler, visual expand, PDF actions, and debounced edit inputs.
 */
export function bindDocEvents(container, artifact, callbacks = {}) {
  const {
    editMode = false,
    onPatch,
    onReRender,
    onExpandVisual,
    onOpenNativeFile,
    onDownloadPdf,
  } = callbacks;

  const shell = container.querySelector('#doc-shell');

  // Outline click & live scroll spy
  const ticks = Array.from(container.querySelectorAll('[data-scroll-target]'));
  ticks.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.scrollTarget);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        ticks.forEach((t) => t.classList.toggle('active', t === btn));
      }
    });
  });

  if (shell && ticks.length) {
    let rafId = 0;
    const updateActiveTick = () => {
      rafId = 0;
      const shellRect = shell.getBoundingClientRect();
      let activeIdx = 0;
      for (let i = 0; i < ticks.length; i++) {
        const el = document.getElementById(ticks[i].dataset.scrollTarget);
        if (!el) continue;
        const top = el.getBoundingClientRect().top - shellRect.top;
        if (top <= 130) activeIdx = i;
      }
      ticks.forEach((t, idx) => t.classList.toggle('active', idx === activeIdx));
    };
    shell.addEventListener(
      'scroll',
      () => {
        if (!rafId) rafId = requestAnimationFrame(updateActiveTick);
      },
      { passive: true },
    );
  }

  // Visual fullscreen expand
  container.querySelectorAll('.doc-expand-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = (artifact.sections || []).find((s) => s.id === btn.dataset.secId);
      if (sec?.visualHtml) onExpandVisual?.(sec.heading || artifact.title, sec.visualHtml);
    });
  });

  // PDF buttons
  container.querySelector('#btn-open-native-file')?.addEventListener('click', () => {
    if (artifact.filePath) onOpenNativeFile?.(artifact.filePath);
  });
  container.querySelector('#btn-download-pdf')?.addEventListener('click', () => {
    onDownloadPdf?.(artifact);
  });

  // Debounced edit mode persistence
  if (editMode && onPatch) {
    let saveTimer = null;
    const schedulePatch = (patch) => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        onPatch(patch);
      }, 360);
    };

    container.querySelector('#doc-title-input')?.addEventListener('input', (e) => {
      artifact.title = e.target.value;
      schedulePatch({ title: artifact.title });
    });

    container.querySelector('#doc-raw-md-input')?.addEventListener('input', (e) => {
      artifact.markdown = e.target.value;
      schedulePatch({ markdown: artifact.markdown });
    });

    container.querySelector('#doc-raw-html-input')?.addEventListener('input', (e) => {
      if (artifact.sections?.length) {
        artifact.sections[0].visualHtml = e.target.value;
        schedulePatch({ sections: artifact.sections });
      }
    });

    container.querySelectorAll('.sec-heading-input').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        artifact.sections[Number(inp.dataset.secIdx)].heading = e.target.value;
        schedulePatch({ sections: artifact.sections });
      });
    });

    container.querySelectorAll('.sec-body-input').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        artifact.sections[Number(inp.dataset.secIdx)].body = e.target.value;
        schedulePatch({ sections: artifact.sections });
      });
    });

    container.querySelectorAll('.sec-caption-input').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        artifact.sections[Number(inp.dataset.secIdx)].caption = e.target.value;
        schedulePatch({ sections: artifact.sections });
      });
    });

    container.querySelectorAll('.sec-del-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        artifact.sections.splice(Number(btn.dataset.secIdx), 1);
        onPatch({ sections: artifact.sections });
        onReRender?.();
      });
    });

    container.querySelector('#btn-add-section')?.addEventListener('click', () => {
      artifact.sections = artifact.sections || [];
      artifact.sections.push({
        id: `sec_${Date.now().toString(36)}`,
        heading: 'New section',
        body: '',
        visualHtml: '',
        visualHeight: 240,
        caption: '',
      });
      onPatch({ sections: artifact.sections });
      onReRender?.();
    });
  }
}
