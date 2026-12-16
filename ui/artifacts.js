import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import {
  ICONS,
  esc,
  relativeTime,
  toFileUri,
  getEsperShareLink,
  downloadBlob,
  artifactToMarkdown,
  exportArtifactHtml,
} from './shared.js';
import { buildDocMarkup, bindDocEvents } from './doc-viewer.js';

const app = new App({ name: 'Esper Docs', version: '2.3.0' }, {});

const state = {
  sessionDocs: [], // only docs created/opened in THIS session
  sessionStartedAt: new Date().toISOString(),
  lastRevision: 0,
  cache: new Map(),
  hostCaps: {},
  filter: 'all', // 'all' | 'pinned'
  query: '',
  openId: null,
  openArtifact: null,
  committedArtifact: null, // last saved snapshot before streaming preview
  liveStreaming: false,
  liveStatus: null, // null | 'streaming' | 'updated'
  editMode: false,
  menuArtifactId: null,
  renamingId: null,
  docSwitcherOpen: false,
  newMenuOpen: false,
  askOpen: false,
  shareModalArtifact: null,
  openLinkModalOpen: false,
  openLinkError: '',
};

let liveStatusTimer = null;
let pollTimer = null;
let pollInFlight = false;
let streamRafId = 0;
let pendingStreamArgs = null;

function setLiveStatus(status, autoClearMs = 0) {
  clearTimeout(liveStatusTimer);
  state.liveStatus = status;
  updateLiveStatusPill();
  if (status && autoClearMs > 0) {
    liveStatusTimer = setTimeout(() => {
      if (state.liveStatus === status) {
        state.liveStatus = null;
        updateLiveStatusPill();
      }
    }, autoClearMs);
  }
}

function renderLiveStatusPillMarkup() {
  if (!state.liveStatus) return '';
  const label = state.liveStatus === 'streaming' ? 'Updating live…' : 'Updated';
  return `<span class="live-status-pill ${state.liveStatus}" id="live-status-pill"><span class="live-dot"></span><span>${label}</span></span>`;
}

function updateLiveStatusPill() {
  const existing = document.getElementById('live-status-pill');
  const left = document.querySelector('.reader-topbar-left');
  if (!state.liveStatus) {
    existing?.remove();
    return;
  }
  const label = state.liveStatus === 'streaming' ? 'Updating live…' : 'Updated';
  if (existing) {
    existing.className = `live-status-pill ${state.liveStatus}`;
    const span = existing.querySelector('span:last-child');
    if (span) span.textContent = label;
  } else if (left) {
    left.insertAdjacentHTML('beforeend', renderLiveStatusPillMarkup());
  }
}

function collectBlockSnapshots(container) {
  if (!container) return [];
  const blocks = container.querySelectorAll('.doc-markdown > *, .doc-section');
  return Array.from(blocks).map((el) => (el.textContent || '').trim());
}

function highlightChangedBlocks(container, prevSnapshots) {
  if (!container || !prevSnapshots?.length) return;
  const prevSet = new Set(prevSnapshots);
  const blocks = container.querySelectorAll('.doc-markdown > *, .doc-section');
  let flashed = 0;
  blocks.forEach((el) => {
    const txt = (el.textContent || '').trim();
    if (txt && !prevSet.has(txt)) {
      el.classList.add('live-block-flash');
      flashed++;
    }
  });
  if (flashed === 0 && blocks.length > 0) {
    blocks[blocks.length - 1].classList.add('live-block-flash');
  }
}

function appendStreamingCaret(container) {
  if (!container) return;
  const targets = container.querySelectorAll('.doc-markdown p, .doc-markdown li, .doc-markdown pre code, .doc-markdown h1, .doc-markdown h2, .doc-markdown h3');
  const last = targets[targets.length - 1];
  if (last) {
    const caret = document.createElement('span');
    caret.className = 'live-stream-caret';
    caret.setAttribute('aria-hidden', 'true');
    last.appendChild(caret);
  }
}

function applyLiveDocUpdate(nextArt, { isStreaming = false, highlightDiff = false } = {}) {
  if (!nextArt) return;
  const readerBody = document.getElementById('reader-body');
  const isSameViewOpen = Boolean(readerBody && state.openArtifact && !state.editMode);

  state.openId = nextArt.id;
  state.openArtifact = nextArt;

  if (!isSameViewOpen) {
    render();
    if (isStreaming) {
      const rb = document.getElementById('reader-body');
      appendStreamingCaret(rb);
    }
    return;
  }

  const prevShell = readerBody.querySelector('#doc-shell');
  const prevScrollTop = prevShell ? prevShell.scrollTop : 0;
  const wasNearBottom = prevShell
    ? prevShell.scrollHeight - prevShell.scrollTop - prevShell.clientHeight < 96
    : false;
  const prevSnapshots = highlightDiff ? collectBlockSnapshots(readerBody) : null;

  const docResult = buildDocMarkup(nextArt, { editMode: false });
  const bodyHtml = typeof docResult === 'string' ? docResult : docResult.html;
  readerBody.innerHTML = bodyHtml;

  const nextShell = readerBody.querySelector('#doc-shell');
  if (nextShell) {
    if (isStreaming && wasNearBottom) {
      nextShell.scrollTop = nextShell.scrollHeight;
    } else {
      nextShell.scrollTop = prevScrollTop;
    }
  }

  if (isStreaming) {
    appendStreamingCaret(readerBody);
  } else if (highlightDiff && prevSnapshots) {
    highlightChangedBlocks(readerBody, prevSnapshots);
  }

  // Update Ask Antigravity context chip title if present
  const askStrong = document.querySelector('#ask-popover .ask-context-chip strong');
  if (askStrong) askStrong.textContent = nextArt.title || 'Untitled document';

  bindDocEvents(readerBody, nextArt, {
    editMode: false,
    onPatch: (patch) => patchDoc(nextArt.id, patch),
    onReRender: () => render(),
    onExpandVisual: openFullscreenModal,
    onOpenNativeFile: openNativeFile,
    onDownloadPdf: downloadPdf,
  });

  updateLiveStatusPill();
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2400);
}

async function copyText(text, successMsg = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(successMsg);
      return true;
    } catch {
      showToast('Copy failed — select and copy manually');
      return false;
    }
  }
}

function upsertSessionDoc(item) {
  if (!item?.id || item.type !== 'doc') return;
  const idx = state.sessionDocs.findIndex((d) => d.id === item.id);
  const normalized = {
    id: item.id,
    title: item.title || 'Untitled document',
    type: 'doc',
    format: item.format || 'doc',
    shareLink: item.shareLink || getEsperShareLink(item),
    starred: Boolean(item.starred),
    updatedAt: item.updatedAt || new Date().toISOString(),
    meta: item.meta || null,
    excerpt: item.excerpt || '',
    thumbVisualHtml: item.thumbVisualHtml || null,
  };
  if (idx >= 0) {
    state.sessionDocs[idx] = {
      ...state.sessionDocs[idx],
      ...normalized,
      thumbVisualHtml: normalized.thumbVisualHtml ?? state.sessionDocs[idx].thumbVisualHtml,
    };
  } else {
    state.sessionDocs.push(normalized);
  }
}

async function refreshSessionDocs({ background = false } = {}) {
  if (pollInFlight) return;
  if (background && (document.hidden || state.liveStreaming || state.editMode || state.renamingId)) {
    return;
  }
  pollInFlight = true;
  try {
    const ids = state.sessionDocs.map((d) => d.id);
    const res = await app.callServerTool({
      name: 'app_get_session_items',
      arguments: {
        ids,
        includeThumbs: !state.openId,
        sinceIso: state.sessionStartedAt,
        typeFilter: 'doc',
        openId: state.openId || undefined,
        openUpdatedAt: state.openArtifact?.updatedAt || undefined,
        lastRevision: background && state.lastRevision ? state.lastRevision : undefined,
      },
    });
    const sc = res?.structuredContent;
    if (!sc) return;
    if (sc.revision) state.lastRevision = sc.revision;
    if (sc.unchanged) return;

    const items = sc.items;
    if (!Array.isArray(items)) return;

    const prevCount = state.sessionDocs.length;
    const prevById = new Map(state.sessionDocs.map((d) => [d.id, d]));
    const docItems = items.filter((x) => x.type === 'doc');
    const itemMap = new Map(docItems.map((x) => [x.id, x]));

    // Keep existing session docs that still exist, plus any newly created docs in this session
    const nextList = [];
    for (const d of state.sessionDocs) {
      if (itemMap.has(d.id)) {
        nextList.push({ ...d, ...itemMap.get(d.id) });
        itemMap.delete(d.id);
      }
    }
    for (const fresh of itemMap.values()) {
      nextList.push(fresh);
    }

    const listChanged =
      nextList.length !== prevCount ||
      nextList.some((d) => {
        const p = prevById.get(d.id);
        return !p || p.updatedAt !== d.updatedAt || p.title !== d.title || p.starred !== d.starred;
      });

    state.sessionDocs = nextList;

    if (state.openId) {
      const stillExists = nextList.find((d) => d.id === state.openId);
      if (!stillExists) {
        state.openId = null;
        state.openArtifact = null;
        render();
        return;
      }

      if (sc.openArtifact && sc.openArtifact.id === state.openId && sc.openArtifact.type === 'doc') {
        const changed = !state.openArtifact || sc.openArtifact.updatedAt !== state.openArtifact.updatedAt;
        if (changed) {
          state.cache.set(sc.openArtifact.id, sc.openArtifact);
          upsertSessionDoc(sc.openArtifact);
          state.committedArtifact = sc.openArtifact;
          setLiveStatus('updated', 2600);
          applyLiveDocUpdate(sc.openArtifact, { isStreaming: false, highlightDiff: true });
        }
      } else if (state.openArtifact && stillExists.updatedAt !== state.openArtifact.updatedAt) {
        const updated = await loadFullDoc(state.openId);
        if (updated) {
          state.committedArtifact = updated;
          setLiveStatus('updated', 2600);
          applyLiveDocUpdate(updated, { isStreaming: false, highlightDiff: true });
        }
      }
    } else if (prevCount === 0 && nextList.length > 0 && background) {
      // A doc was created in this blank session (e.g. via save_doc) — auto-open it live!
      const newest = [...nextList].sort(
        (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0),
      )[0];
      if (newest) {
        const full = await loadFullDoc(newest.id);
        if (full) {
          state.committedArtifact = full;
          setLiveStatus('updated', 2600);
          render();
        }
      }
    } else if (listChanged) {
      render();
    }
  } catch (err) {
    if (!background) console.error('Refresh session docs failed:', err);
  } finally {
    pollInFlight = false;
  }
}

function startLiveSync() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    refreshSessionDocs({ background: true });
  }, 1000);
}

async function loadFullDoc(id) {
  const meta = state.sessionDocs.find((a) => a.id === id);
  const cached = state.cache.get(id);
  if (cached && (!meta || cached.updatedAt === meta.updatedAt)) {
    state.openId = id;
    state.openArtifact = cached;
    return cached;
  }
  try {
    const res = await app.callServerTool({
      name: 'app_get_artifact',
      arguments: { artifactId: id },
    });
    const art = res?.structuredContent?.artifact;
    if (art && art.type === 'doc') {
      state.cache.set(art.id, art);
      upsertSessionDoc(art);
      state.openId = art.id;
      state.openArtifact = art;
      return art;
    }
  } catch (err) {
    console.error('Load doc failed:', err);
  }
  return null;
}

async function patchDoc(artifactId, patch) {
  try {
    const res = await app.callServerTool({
      name: 'app_patch_artifact',
      arguments: { artifactId, patch, includeThumbs: false },
    });
    const sc = res?.structuredContent;
    if (sc?.artifact && sc.artifact.type === 'doc') {
      state.cache.set(sc.artifact.id, sc.artifact);
      upsertSessionDoc(sc.artifact);
      if (state.openId === sc.artifact.id) state.openArtifact = sc.artifact;
    }
  } catch (err) {
    console.error('Patch doc failed:', err);
  }
}

async function createBlankDoc() {
  state.newMenuOpen = false;
  try {
    const res = await app.callServerTool({
      name: 'app_create_blank',
      arguments: { type: 'doc' },
    });
    const sc = res?.structuredContent;
    if (sc?.artifact) {
      state.cache.set(sc.artifact.id, sc.artifact);
      upsertSessionDoc(sc.indexItem || sc.artifact);
      state.openId = sc.artifact.id;
      state.openArtifact = sc.artifact;
      state.editMode = true;
      render();
      showToast('Created new document');
    }
  } catch (err) {
    console.error('Create blank doc failed:', err);
    showToast('Could not create document');
  }
}

function renderOpenLinkError() {
  const el = document.getElementById('open-link-error');
  if (!el) return;
  el.textContent = state.openLinkError || '';
  el.style.display = state.openLinkError ? 'block' : 'none';
}

async function openByShareLink(rawLink) {
  const link = String(rawLink || '').trim();
  if (!link) {
    state.openLinkError = 'Paste an esper://doc/... link or artifact ID.';
    renderOpenLinkError();
    return;
  }
  try {
    const res = await app.callServerTool({
      name: 'app_open_link',
      arguments: { link },
    });
    if (res?.isError || !res?.structuredContent?.artifact) {
      state.openLinkError = res?.content?.[0]?.text || 'Esper not found for this link.';
      renderOpenLinkError();
      return;
    }
    const art = res.structuredContent.artifact;
    if (art.type !== 'doc') {
      state.openLinkError = 'This link points to a Design canvas. Open it in Esper Canvas.';
      renderOpenLinkError();
      return;
    }
    state.cache.set(art.id, art);
    upsertSessionDoc(res.structuredContent.indexItem || art);
    state.openId = art.id;
    state.openArtifact = art;
    state.editMode = false;
    state.openLinkModalOpen = false;
    state.openLinkError = '';
    render();
    showToast(`Opened "${art.title}"`);
  } catch (err) {
    state.openLinkError = `Failed to open link: ${err.message || err}`;
    renderOpenLinkError();
  }
}

async function importEsperFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const res = await app.callServerTool({
      name: 'app_import_esper',
      arguments: { bundleJson: text },
    });
    if (res?.isError || !res?.structuredContent?.artifact) {
      state.openLinkError = res?.content?.[0]?.text || 'Invalid .esper.json file.';
      renderOpenLinkError();
      return;
    }
    const art = res.structuredContent.artifact;
    if (art.type !== 'doc') {
      state.openLinkError = 'Imported file is a Design canvas — open it in Esper Canvas.';
      renderOpenLinkError();
      return;
    }
    state.cache.set(art.id, art);
    upsertSessionDoc(res.structuredContent.indexItem || art);
    state.openId = art.id;
    state.openArtifact = art;
    state.editMode = false;
    state.openLinkModalOpen = false;
    state.openLinkError = '';
    render();
    showToast(`Imported "${art.title}"`);
  } catch (err) {
    state.openLinkError = `Import failed: ${err.message || err}`;
    renderOpenLinkError();
  }
}

async function exportPortableEsper(artifact) {
  try {
    const res = await app.callServerTool({
      name: 'app_export_esper',
      arguments: { artifactId: artifact.id },
    });
    const sc = res?.structuredContent;
    if (sc?.fileName) {
      showToast(`Saved Downloads/${sc.fileName}`);
      return;
    }
  } catch {
    // fallback
  }
  const bundle = {
    esperVersion: 1,
    exportedAt: new Date().toISOString(),
    shareLink: getEsperShareLink(artifact),
    artifact,
  };
  downloadBlob(
    `${artifact.title || 'esper'}.esper.json`,
    JSON.stringify(bundle, null, 2),
    'application/json;charset=utf-8',
    showToast,
  );
}

async function exportViaServer(artifact, format = 'html') {
  try {
    const res = await app.callServerTool({
      name: 'app_export_artifact',
      arguments: { artifactId: artifact.id, format },
    });
    const sc = res?.structuredContent;
    if (sc?.fileName) {
      showToast(`Exported to Downloads/${sc.fileName}`);
      return;
    }
  } catch {
    // fallback
  }
  exportArtifactHtml(artifact, showToast);
}

async function openNativeFile(filePath) {
  const uri = toFileUri(filePath);
  if (!uri) return;
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) showToast('Native file preview unavailable here');
  } catch {
    showToast('Native file preview unavailable here');
  }
}

async function downloadPdf(artifact) {
  try {
    const res = await app.callServerTool({
      name: 'app_get_pdf_base64',
      arguments: { artifactId: artifact.id },
    });
    const sc = res?.structuredContent;
    if (!sc?.base64) {
      showToast('PDF file not available');
      return;
    }
    const bin = atob(sc.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    downloadBlob(
      sc.fileName || `${artifact.title}.pdf`,
      new Blob([bytes], { type: 'application/pdf' }),
      'application/pdf',
      showToast,
    );
  } catch {
    showToast('Could not download PDF');
  }
}

function getFilteredList() {
  const q = state.query.trim().toLowerCase();
  return [...state.sessionDocs]
    .sort((a, b) => {
      if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
      return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
    })
    .filter((a) => {
      if (state.filter === 'pinned' && !a.starred) return false;
      if (!q) return true;
      return (
        (a.title || '').toLowerCase().includes(q) ||
        (a.format || '').toLowerCase().includes(q) ||
        (a.meta?.tag || '').toLowerCase().includes(q) ||
        (a.excerpt || '').toLowerCase().includes(q)
      );
    });
}

function renderCardThumb(item) {
  if (item.thumbVisualHtml) {
    return `
      <div class="gallery-stage">
        <div class="gallery-doc-visual">
          <iframe style="width:600px;height:360px;transform:scale(0.42)" srcdoc="${esc(item.thumbVisualHtml)}" sandbox="allow-scripts" loading="lazy"></iframe>
        </div>
      </div>`;
  }

  const fmtLabel = item.format === 'pdf' ? 'PDF' : item.format === 'md' ? 'MD' : 'DOC';
  return `
    <div class="gallery-stage">
      <div class="gallery-doc-paper">
        <div class="gallery-doc-paper-top">
          <span class="gallery-doc-fmt fmt-${esc(item.format || 'doc')}">${fmtLabel}</span>
          ${item.meta?.date ? `<span class="gallery-doc-date">${esc(item.meta.date)}</span>` : ''}
        </div>
        <h4>${esc(item.title)}</h4>
        <p>${esc(item.excerpt || 'Blank document')}</p>
      </div>
    </div>`;
}

function buildShareModalMarkup() {
  const art = state.shareModalArtifact;
  if (!art) return '';
  const shareLink = getEsperShareLink(art);
  return `
    <div class="dialog-backdrop open" id="share-modal-backdrop">
      <div class="dialog-card" role="dialog" aria-label="Share Document">
        <div class="dialog-header">
          <div class="dialog-title-wrap">
            <span class="glyph-doc" style="display:inline-flex">${ICONS.doc}</span>
            <h3>Share Document</h3>
          </div>
          <button class="icon-btn" id="btn-close-share">${ICONS.close}</button>
        </div>
        <div class="dialog-body">
          <div class="dialog-section">
            <label class="dialog-label">Esper session link</label>
            <p class="dialog-hint">Paste this link in any other Antigravity session or click <strong>+ → Open from link</strong>.</p>
            <div class="share-link-row">
              <input class="edit-input share-link-input" id="share-link-input" readonly value="${esc(shareLink)}" />
              <button class="btn-primary" id="btn-copy-share-link">${ICONS.copy}<span>Copy</span></button>
            </div>
          </div>
          <div class="dialog-divider"></div>
          <div class="dialog-section">
            <label class="dialog-label">Portable file (cross-machine)</label>
            <p class="dialog-hint">Export a self-contained <code>.esper.json</code> file to share with another machine or teammate.</p>
            <button class="btn-secondary" id="btn-export-portable">${ICONS.download}<span>Download .esper.json</span></button>
          </div>
        </div>
      </div>
    </div>`;
}

function buildOpenLinkModalMarkup() {
  if (!state.openLinkModalOpen) return '';
  return `
    <div class="dialog-backdrop open" id="open-link-backdrop">
      <div class="dialog-card" role="dialog" aria-label="Open shared Esper">
        <div class="dialog-header">
          <div class="dialog-title-wrap">
            <span style="display:inline-flex;color:var(--text-muted)">${ICONS.link}</span>
            <h3>Open shared Esper</h3>
          </div>
          <button class="icon-btn" id="btn-close-open-link">${ICONS.close}</button>
        </div>
        <div class="dialog-body">
          <div class="dialog-section">
            <label class="dialog-label">Paste Esper link</label>
            <div class="share-link-row">
              <input class="edit-input" id="open-link-input" placeholder="esper://doc/..." autocomplete="off" />
              <button class="btn-primary" id="btn-submit-open-link">Open</button>
            </div>
            <div class="dialog-error" id="open-link-error" style="display:${state.openLinkError ? 'block' : 'none'}">${esc(state.openLinkError)}</div>
          </div>
          <div class="dialog-or"><span>or</span></div>
          <div class="dialog-section">
            <label class="dialog-label">Import portable file</label>
            <input type="file" id="import-esper-file" accept=".json,.esper.json" style="display:none" />
            <button class="btn-secondary" id="btn-trigger-import-file">${ICONS.upload}<span>Choose .esper.json file</span></button>
          </div>
        </div>
      </div>
    </div>`;
}

function renderGalleryView() {
  const list = getFilteredList();
  const cardsHtml = list.length
    ? list
        .map((item) => {
          const isMenuOpen = state.menuArtifactId === item.id;
          const isRenaming = state.renamingId === item.id;

          return `
            <article class="gallery-card ${isMenuOpen ? 'menu-open' : ''}" data-card-id="${esc(item.id)}">
              <div class="gallery-card-frame" data-open-id="${esc(item.id)}">
                ${renderCardThumb(item)}
                <button class="card-dots-btn" data-menu-id="${esc(item.id)}" title="Actions">${ICONS.dots}</button>
                <div class="card-context-menu ${isMenuOpen ? 'open' : ''}" data-ctx-for="${esc(item.id)}">
                  <button class="ctx-item" data-ctx-act="share" data-id="${esc(item.id)}">
                    <span class="ctx-left">${ICONS.link}<span>Share</span></span>
                  </button>
                  <button class="ctx-item" data-ctx-act="pin" data-id="${esc(item.id)}">
                    <span class="ctx-left">${item.starred ? ICONS.pinFilled : ICONS.pin}<span>${item.starred ? 'Unpin' : 'Pin'}</span></span>
                    <span class="ctx-key">P</span>
                  </button>
                  <button class="ctx-item" data-ctx-act="rename" data-id="${esc(item.id)}">
                    <span class="ctx-left">${ICONS.edit}<span>Rename</span></span>
                    <span class="ctx-key">R</span>
                  </button>
                  <button class="ctx-item" data-ctx-act="duplicate" data-id="${esc(item.id)}">
                    <span class="ctx-left">${ICONS.copy}<span>Duplicate</span></span>
                  </button>
                  <button class="ctx-item" data-ctx-act="export" data-id="${esc(item.id)}">
                    <span class="ctx-left">${ICONS.share}<span>Export</span></span>
                  </button>
                  <div class="ctx-sep"></div>
                  <button class="ctx-item danger" data-ctx-act="delete" data-id="${esc(item.id)}">
                    <span class="ctx-left">${ICONS.trash}<span>Delete</span></span>
                    <span class="ctx-key">Del</span>
                  </button>
                </div>
              </div>
              <div class="gallery-card-info">
                ${
                  isRenaming
                    ? `<input class="rename-inline-input" id="rename-input-${esc(item.id)}" data-rename-id="${esc(item.id)}" value="${esc(item.title)}" />`
                    : `<div class="gallery-card-title" data-open-id="${esc(item.id)}" title="${esc(item.title)}">${esc(item.title)}</div>`
                }
                <div class="gallery-card-sub">
                  <span>${relativeTime(item.updatedAt)}</span>
                  <span class="gallery-card-icons">
                    ${item.starred ? `<span class="pin-indicator" title="Pinned">${ICONS.pinFilled}</span>` : ''}
                    <span class="type-glyph glyph-doc" title="${esc((item.format || 'doc').toUpperCase())}">${ICONS.doc}</span>
                  </span>
                </div>
              </div>
            </article>`;
        })
        .join('')
    : `<div class="empty-state blank-session-state">
        <div class="blank-session-title">New Docs session</div>
        <p class="blank-session-sub">Create a blank Document or open a shared Esper link from another session.</p>
        <div class="blank-session-actions">
          <button class="pill-trigger" id="blank-new-doc">
            <span class="glyph-doc" style="display:inline-flex">${ICONS.doc}</span>
            <span>New Document</span>
          </button>
          <button class="pill-trigger" id="blank-open-link">
            ${ICONS.link}
            <span>Open link</span>
          </button>
        </div>
      </div>`;

  return `
    <div class="vault-shell">
      <header class="vault-header clean-header">
        <div class="vault-controls">
          <div class="vault-title">
            <span class="glyph-doc" style="display:inline-flex">${ICONS.doc}</span>
            <span>Docs</span>
            <span class="count-badge">${state.sessionDocs.length}</span>
          </div>
          <div class="vault-right-controls">
            <div class="search-box">
              ${ICONS.search}
              <input class="search-input" id="vault-search" value="${esc(state.query)}" placeholder="Search docs..." />
            </div>
            <div class="filter-pills">
              ${[
                ['all', 'All'],
                ['pinned', 'Pinned'],
              ]
                .map(
                  ([key, label]) =>
                    `<button class="filter-pill ${state.filter === key ? 'active' : ''}" data-filter="${key}">${label}</button>`,
                )
                .join('')}
            </div>
            <div class="menu-wrap">
              <button class="icon-btn plus-tab-btn" id="btn-docs-new" title="New">${ICONS.plus}</button>
              <div class="dropdown new-esper-menu ${state.newMenuOpen ? 'open' : ''}" id="docs-new-menu" style="right:0;left:auto">
                <div class="dropdown-heading">New</div>
                <button class="dropdown-item" data-docs-new-act="doc">
                  <span class="menu-glyph glyph-doc">${ICONS.doc}</span>
                  <span>Document</span>
                </button>
                <div class="dropdown-sep"></div>
                <button class="dropdown-item" data-docs-new-act="open-link">
                  <span class="menu-glyph">${ICONS.link}</span>
                  <span>Open from link</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>

      <main class="vault-grid-scroll">
        ${list.length ? `<div class="gallery-grid" id="gallery-grid">${cardsHtml}</div>` : cardsHtml}
      </main>
    </div>`;
}

function renderOpenedDoc(art) {
  const canMessage = Boolean(state.hostCaps?.message);
  const canContext = Boolean(state.hostCaps?.updateModelContext);
  const docResult = buildDocMarkup(art, { editMode: state.editMode });
  const bodyHtml = typeof docResult === 'string' ? docResult : docResult.html;

  return `
    <div class="reader-page">
      <header class="reader-topbar">
        <div class="reader-topbar-left">
          <button class="icon-btn" id="btn-back-gallery" title="Back to Docs">${ICONS.back}<span>Docs</span></button>
          <div class="menu-wrap">
            <button class="icon-btn" id="btn-doc-switcher" title="Switch document">
              <span class="glyph-doc" style="display:inline-flex">${ICONS.doc}</span>
              ${ICONS.chevron}
            </button>
            <div class="dropdown ${state.docSwitcherOpen ? 'open' : ''}" id="doc-switcher-menu">
              <div class="dropdown-heading">Session Docs</div>
              ${state.sessionDocs
                .map(
                  (d) =>
                    `<button class="dropdown-item ${d.id === art.id ? 'active-item' : ''}" data-switch-open="${esc(d.id)}"><span class="glyph-doc" style="display:inline-flex">${ICONS.doc}</span><span class="trunc">${esc(d.title)}</span></button>`,
                )
                .join('')}
            </div>
          </div>
          ${renderLiveStatusPillMarkup()}
        </div>
        <div class="reader-topbar-right">
          <button class="icon-btn ${state.editMode ? 'active' : ''}" id="btn-toggle-edit">
            ${state.editMode ? ICONS.eye : ICONS.edit}
            <span>${state.editMode ? 'Done' : 'Edit'}</span>
          </button>
          <button class="icon-btn" id="btn-copy-md" title="Copy Markdown">${ICONS.copy}</button>
          <button class="pill-trigger" id="btn-share-open" title="Share link or .esper.json">${ICONS.link}<span>Share</span></button>
          <button class="pill-trigger" id="btn-export-open" title="Export to Downloads">${ICONS.share}<span>Export</span></button>
        </div>
      </header>

      <main class="workspace-body" id="reader-body">${bodyHtml}</main>

      ${
        canMessage || canContext
          ? `<div class="ask-popover ${state.askOpen ? 'open' : ''}" id="ask-popover">
              <div class="ask-context-chip">
                <span>Doc: <strong>${esc(art.title)}</strong></span>
                <button class="mini-btn" id="btn-close-ask">${ICONS.close}</button>
              </div>
              <textarea class="edit-textarea" id="ask-input" placeholder="Ask Antigravity to revise, expand, or summarize this document..." style="min-height:68px"></textarea>
              <div class="ask-actions">
                ${canContext ? `<button class="btn-secondary" id="btn-attach-ctx">Attach context</button>` : ''}
                ${canMessage ? `<button class="btn-primary" id="btn-send-ask">Send</button>` : ''}
              </div>
            </div>
            <div class="floating-bar compact-bar">
              <button class="tool-btn" id="bar-copy-md" title="Copy Markdown">${ICONS.copy}</button>
              <div class="bar-divider"></div>
              <button class="tool-btn ask-btn" id="btn-ask-antigravity">${ICONS.sparkle}<span>Ask Antigravity</span></button>
            </div>`
          : ''
      }
    </div>`;
}

function render() {
  const root = document.getElementById('app');
  const mainHtml = state.openArtifact ? renderOpenedDoc(state.openArtifact) : renderGalleryView();

  root.innerHTML = `
    ${mainHtml}
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal-bar">
        <strong id="modal-title"></strong>
        <button class="icon-btn" id="btn-close-modal" style="color:#fff">${ICONS.close} Close</button>
      </div>
      <div class="modal-frame-box">
        <iframe id="modal-iframe" sandbox="allow-scripts"></iframe>
      </div>
    </div>
    ${buildShareModalMarkup()}
    ${buildOpenLinkModalMarkup()}
    <div class="toast" id="toast"></div>`;

  bindEvents();
  bindDialogEvents();
}

function openFullscreenModal(title, html) {
  const backdrop = document.getElementById('modal-backdrop');
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-iframe').srcdoc = html;
  backdrop.classList.add('open');
}

function closeFullscreenModal() {
  const backdrop = document.getElementById('modal-backdrop');
  backdrop?.classList.remove('open');
  const ifr = document.getElementById('modal-iframe');
  if (ifr) ifr.srcdoc = '';
}

function closeCardMenusInDom() {
  if (!state.menuArtifactId) return;
  state.menuArtifactId = null;
  document.querySelectorAll('.card-context-menu.open').forEach((m) => m.classList.remove('open'));
  document.querySelectorAll('.gallery-card.menu-open').forEach((c) => c.classList.remove('menu-open'));
}

function bindDialogEvents() {
  document.getElementById('btn-close-share')?.addEventListener('click', () => {
    state.shareModalArtifact = null;
    render();
  });
  document.getElementById('share-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'share-modal-backdrop') {
      state.shareModalArtifact = null;
      render();
    }
  });
  document.getElementById('btn-copy-share-link')?.addEventListener('click', () => {
    const inp = document.getElementById('share-link-input');
    if (inp) copyText(inp.value, 'Link copied — paste in any session');
  });
  document.getElementById('share-link-input')?.addEventListener('click', (e) => e.target.select());
  document.getElementById('btn-export-portable')?.addEventListener('click', () => {
    if (state.shareModalArtifact) exportPortableEsper(state.shareModalArtifact);
  });

  document.getElementById('btn-close-open-link')?.addEventListener('click', () => {
    state.openLinkModalOpen = false;
    state.openLinkError = '';
    render();
  });
  document.getElementById('open-link-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'open-link-backdrop') {
      state.openLinkModalOpen = false;
      state.openLinkError = '';
      render();
    }
  });
  const linkInput = document.getElementById('open-link-input');
  if (linkInput) {
    linkInput.focus();
    linkInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') openByShareLink(linkInput.value);
    });
  }
  document.getElementById('btn-submit-open-link')?.addEventListener('click', () => {
    openByShareLink(document.getElementById('open-link-input')?.value);
  });
  document.getElementById('btn-trigger-import-file')?.addEventListener('click', () => {
    document.getElementById('import-esper-file')?.click();
  });
  document.getElementById('import-esper-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importEsperFile(file);
  });
}

function bindEvents() {
  document.getElementById('btn-close-modal')?.addEventListener('click', closeFullscreenModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeFullscreenModal();
  });

  if (!state.openArtifact) {
    bindGalleryEvents();
  } else {
    bindOpenedDocEvents(state.openArtifact);
  }
}

function bindGalleryEvents() {
  document.getElementById('blank-new-doc')?.addEventListener('click', createBlankDoc);
  document.getElementById('blank-open-link')?.addEventListener('click', () => {
    state.openLinkError = '';
    state.openLinkModalOpen = true;
    render();
  });

  document.getElementById('btn-docs-new')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.newMenuOpen = !state.newMenuOpen;
    document.getElementById('docs-new-menu')?.classList.toggle('open', state.newMenuOpen);
  });

  document.querySelectorAll('[data-docs-new-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.docsNewAct;
      state.newMenuOpen = false;
      document.getElementById('docs-new-menu')?.classList.remove('open');
      if (act === 'doc') {
        createBlankDoc();
      } else if (act === 'open-link') {
        state.openLinkError = '';
        state.openLinkModalOpen = true;
        render();
      }
    });
  });

  const searchInp = document.getElementById('vault-search');
  searchInp?.addEventListener('input', (e) => {
    state.query = e.target.value;
    const q = state.query.trim().toLowerCase();
    const indexMap = new Map(state.sessionDocs.map((x) => [x.id, x]));
    document.querySelectorAll('.gallery-card').forEach((card) => {
      const item = indexMap.get(card.dataset.cardId);
      if (!item) return;
      const match =
        !q ||
        (item.title || '').toLowerCase().includes(q) ||
        (item.format || '').toLowerCase().includes(q) ||
        (item.meta?.tag || '').toLowerCase().includes(q) ||
        (item.excerpt || '').toLowerCase().includes(q);
      card.style.display = match ? '' : 'none';
    });
  });

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      state.menuArtifactId = null;
      render();
    });
  });

  document.querySelectorAll('[data-open-id]').forEach((el) => {
    el.addEventListener('click', async (e) => {
      if (e.target.closest('.card-dots-btn') || e.target.closest('.card-context-menu')) return;
      const id = el.dataset.openId;
      state.menuArtifactId = null;
      state.editMode = false;
      const art = await loadFullDoc(id);
      if (art) render();
    });
  });

  document.querySelectorAll('[data-menu-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.menuId;
      const wasOpen = state.menuArtifactId === id;
      closeCardMenusInDom();
      if (!wasOpen) {
        state.menuArtifactId = id;
        const card = btn.closest('.gallery-card');
        card?.classList.add('menu-open');
        card?.querySelector('.card-context-menu')?.classList.add('open');
      }
    });
  });

  document.querySelectorAll('[data-ctx-act]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const act = btn.dataset.ctxAct;
      const id = btn.dataset.id;
      const item = state.sessionDocs.find((a) => a.id === id);
      closeCardMenusInDom();
      if (!item) return;

      if (act === 'share') {
        const full = state.cache.get(id) || (await loadFullDoc(id)) || item;
        state.openId = null;
        state.openArtifact = null;
        state.shareModalArtifact = full;
        render();
      } else if (act === 'pin') {
        item.starred = !item.starred;
        await patchDoc(id, { starred: item.starred });
        render();
        showToast(item.starred ? 'Pinned' : 'Unpinned');
      } else if (act === 'rename') {
        state.renamingId = id;
        render();
        const inp = document.getElementById(`rename-input-${id}`);
        if (inp) {
          inp.focus();
          inp.select();
        }
      } else if (act === 'duplicate') {
        const res = await app.callServerTool({
          name: 'app_duplicate_artifact',
          arguments: { artifactId: id, includeThumbs: true },
        });
        const dupId = res?.structuredContent?.duplicatedId;
        if (dupId) {
          const dup = (res.structuredContent.index || []).find((x) => x.id === dupId);
          if (dup) upsertSessionDoc(dup);
          render();
          showToast(`Duplicated "${item.title}"`);
        }
      } else if (act === 'export') {
        await exportViaServer(item);
      } else if (act === 'delete') {
        await app.callServerTool({
          name: 'app_delete_artifact',
          arguments: { artifactId: id, includeThumbs: false },
        });
        state.cache.delete(id);
        state.sessionDocs = state.sessionDocs.filter((a) => a.id !== id);
        render();
        showToast(`Deleted "${item.title}"`);
      }
    });
  });

  if (state.renamingId) {
    const inp = document.getElementById(`rename-input-${state.renamingId}`);
    if (inp) {
      const commitRename = async () => {
        const id = inp.dataset.renameId;
        const nextTitle = inp.value.trim();
        state.renamingId = null;
        if (nextTitle) {
          const item = state.sessionDocs.find((a) => a.id === id);
          if (item && item.title !== nextTitle) {
            item.title = nextTitle;
            await patchDoc(id, { title: nextTitle });
            showToast('Renamed');
          }
        }
        render();
      };
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commitRename();
        if (e.key === 'Escape') {
          state.renamingId = null;
          render();
        }
      });
      inp.addEventListener('blur', commitRename);
    }
  }
}

function bindOpenedDocEvents(art) {
  document.getElementById('btn-back-gallery')?.addEventListener('click', () => {
    state.openId = null;
    state.openArtifact = null;
    state.editMode = false;
    state.askOpen = false;
    state.docSwitcherOpen = false;
    render();
  });

  document.getElementById('btn-share-open')?.addEventListener('click', () => {
    state.shareModalArtifact = art;
    render();
  });

  document.getElementById('btn-export-open')?.addEventListener('click', () => exportViaServer(art));

  const copyMd = async () => {
    const ok = await copyText(artifactToMarkdown(art), 'Copied Markdown');
    if (!ok) await exportViaServer(art, 'md');
  };
  document.getElementById('btn-copy-md')?.addEventListener('click', copyMd);
  document.getElementById('bar-copy-md')?.addEventListener('click', copyMd);

  document.getElementById('btn-doc-switcher')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.docSwitcherOpen = !state.docSwitcherOpen;
    document.getElementById('doc-switcher-menu')?.classList.toggle('open', state.docSwitcherOpen);
  });

  document.querySelectorAll('[data-switch-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.docSwitcherOpen = false;
      state.editMode = false;
      await loadFullDoc(btn.dataset.switchOpen);
      render();
    });
  });

  document.getElementById('btn-toggle-edit')?.addEventListener('click', () => {
    state.editMode = !state.editMode;
    render();
  });

  document.getElementById('btn-ask-antigravity')?.addEventListener('click', () => {
    state.askOpen = !state.askOpen;
    document.getElementById('ask-popover')?.classList.toggle('open', state.askOpen);
    if (state.askOpen) document.getElementById('ask-input')?.focus();
  });
  document.getElementById('btn-close-ask')?.addEventListener('click', () => {
    state.askOpen = false;
    document.getElementById('ask-popover')?.classList.remove('open');
  });

  const shareLink = getEsperShareLink(art);
  const ctxText = `Active Esper Doc:\n- Title: "${art.title}" (artifactId=${art.id}, link=${shareLink})`;
  document.getElementById('btn-attach-ctx')?.addEventListener('click', async () => {
    try {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: ctxText,
            _meta: { 'com.google.antigravity/ui': { label: art.title } },
          },
        ],
      });
      state.askOpen = false;
      document.getElementById('ask-popover')?.classList.remove('open');
      showToast('Attached context');
    } catch {
      showToast('Could not attach context');
    }
  });

  document.getElementById('btn-send-ask')?.addEventListener('click', async () => {
    const inp = document.getElementById('ask-input');
    const prompt = inp?.value?.trim();
    if (!prompt) return;
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: `${ctxText}\n\nUser request: ${prompt}` }],
      });
      if (inp) inp.value = '';
      state.askOpen = false;
      document.getElementById('ask-popover')?.classList.remove('open');
      showToast('Sent to Antigravity');
    } catch {
      showToast('Could not send message');
    }
  });

  const readerBody = document.getElementById('reader-body');
  if (readerBody) {
    bindDocEvents(readerBody, art, {
      editMode: state.editMode,
      onPatch: (patch) => patchDoc(art.id, patch),
      onReRender: () => render(),
      onExpandVisual: openFullscreenModal,
      onOpenNativeFile: openNativeFile,
      onDownloadPdf: downloadPdf,
    });
  }
}

window.addEventListener('click', () => {
  closeCardMenusInDom();
  if (state.docSwitcherOpen) {
    state.docSwitcherOpen = false;
    document.getElementById('doc-switcher-menu')?.classList.remove('open');
  }
  if (state.newMenuOpen) {
    state.newMenuOpen = false;
    document.getElementById('docs-new-menu')?.classList.remove('open');
  }
});

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
    if (e.key === 'Escape') {
      if (state.openLinkModalOpen) {
        state.openLinkModalOpen = false;
        state.openLinkError = '';
        render();
      } else if (state.shareModalArtifact) {
        state.shareModalArtifact = null;
        render();
      }
    }
    return;
  }

  if (state.menuArtifactId && !state.openArtifact) {
    const key = e.key.toLowerCase();
    const id = state.menuArtifactId;
    if (key === 'p') {
      document.querySelector(`[data-ctx-for="${id}"] [data-ctx-act="pin"]`)?.click();
      return;
    }
    if (key === 'r') {
      e.preventDefault();
      document.querySelector(`[data-ctx-for="${id}"] [data-ctx-act="rename"]`)?.click();
      return;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      document.querySelector(`[data-ctx-for="${id}"] [data-ctx-act="delete"]`)?.click();
      return;
    }
  }

  if (e.key === 'Escape') {
    closeFullscreenModal();
    closeCardMenusInDom();
    if (state.shareModalArtifact) {
      state.shareModalArtifact = null;
      render();
    } else if (state.openLinkModalOpen) {
      state.openLinkModalOpen = false;
      state.openLinkError = '';
      render();
    } else if (state.askOpen) {
      state.askOpen = false;
      document.getElementById('ask-popover')?.classList.remove('open');
    } else if (state.openArtifact) {
      state.openId = null;
      state.openArtifact = null;
      state.editMode = false;
      render();
    }
  }
});

window.addEventListener('focus', () => refreshSessionDocs());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshSessionDocs();
});

function buildStreamingPreviewArtifact(args) {
  if (!args || typeof args !== 'object') return null;
  const hasContent =
    typeof args.markdown === 'string' ||
    (Array.isArray(args.sections) && args.sections.length > 0) ||
    typeof args.title === 'string';
  if (!hasContent) return null;

  const targetId = args.artifactId || state.openId || '__streaming_doc__';
  const base =
    state.committedArtifact?.id === targetId
      ? state.committedArtifact
      : state.cache.get(targetId) ||
        (state.openArtifact?.id === targetId ? state.openArtifact : null);

  const sections = Array.isArray(args.sections) && args.sections.length
    ? args.sections.map((s, i) => ({
        id: s?.id || `stream_sec_${i}`,
        heading: s?.heading || '',
        body: s?.body ?? '',
        visualHtml: s?.visualHtml ?? '',
        visualHeight: s?.visualHeight ?? 260,
        caption: s?.caption ?? '',
      }))
    : typeof args.markdown === 'string'
      ? []
      : base?.sections ?? [];

  const markdown =
    typeof args.markdown === 'string'
      ? args.markdown
      : sections.length
        ? ''
        : base?.markdown ?? '';

  return {
    id: targetId,
    title: args.title || base?.title || 'Updating document…',
    type: 'doc',
    format: args.format || base?.format || (markdown ? 'md' : 'doc'),
    starred: base?.starred ?? false,
    updatedAt: new Date().toISOString(),
    filePath: args.filePath || base?.filePath || null,
    pdfMeta: base?.pdfMeta || null,
    meta: {
      date: args.date || base?.meta?.date || '',
      author: args.author || base?.meta?.author || 'Antigravity',
      tag: args.tag || base?.meta?.tag || 'Doc',
    },
    markdown,
    sections,
  };
}

function flushStreamingPreview() {
  streamRafId = 0;
  const args = pendingStreamArgs;
  pendingStreamArgs = null;
  if (!args) return;

  const preview = buildStreamingPreviewArtifact(args);
  if (!preview) return;

  if (!state.liveStreaming) {
    state.committedArtifact = state.openArtifact;
    state.liveStreaming = true;
    state.editMode = false;
  }
  setLiveStatus('streaming');
  applyLiveDocUpdate(preview, { isStreaming: true, highlightDiff: false });
}

function handleToolInputLive(params) {
  const args = params?.arguments;
  if (!args || typeof args !== 'object') return;
  // Only enter live preview if the call is actually writing/updating content
  const isWrite =
    typeof args.markdown === 'string' ||
    (Array.isArray(args.sections) && args.sections.length > 0) ||
    Boolean(args.filePath);
  if (!isWrite) return;

  pendingStreamArgs = args;
  if (!streamRafId) {
    streamRafId = requestAnimationFrame(flushStreamingPreview);
  }
}

app.ontoolinputpartial = (params) => handleToolInputLive(params);
app.ontoolinput = (params) => handleToolInputLive(params);

app.ontoolcancelled = () => {
  if (streamRafId) {
    cancelAnimationFrame(streamRafId);
    streamRafId = 0;
  }
  pendingStreamArgs = null;
  if (state.liveStreaming) {
    state.liveStreaming = false;
    setLiveStatus(null);
    if (state.committedArtifact) {
      applyLiveDocUpdate(state.committedArtifact, { isStreaming: false, highlightDiff: false });
    } else {
      state.openId = null;
      state.openArtifact = null;
      render();
    }
  }
};

app.ontoolresult = async (result) => {
  if (streamRafId) {
    cancelAnimationFrame(streamRafId);
    streamRafId = 0;
  }
  pendingStreamArgs = null;
  const wasStreaming = state.liveStreaming;
  state.liveStreaming = false;

  const sc = result?.structuredContent;
  if (!sc) {
    if (wasStreaming) setLiveStatus(null);
    return;
  }
  if (sc.initialFilter === 'all' || sc.initialFilter === 'pinned') state.filter = sc.initialFilter;

  const openedId = sc.openedArtifactId || sc.openArtifactId || null;
  if (!openedId) {
    if (wasStreaming) setLiveStatus(null);
    render();
    return;
  }

  if (sc.indexItem) upsertSessionDoc(sc.indexItem);

  const prevOpenId = state.committedArtifact?.id || state.openId;
  const prevUpdatedAt = state.committedArtifact?.updatedAt || state.openArtifact?.updatedAt;

  let nextArt = null;
  if (sc.openArtifact && sc.openArtifact.type === 'doc') {
    state.cache.set(sc.openArtifact.id, sc.openArtifact);
    upsertSessionDoc(sc.openArtifact);
    nextArt = sc.openArtifact;
  } else {
    nextArt = await loadFullDoc(openedId);
  }

  if (!nextArt) {
    setLiveStatus(null);
    render();
    return;
  }

  const isUpdateToSameDoc = prevOpenId === nextArt.id && prevUpdatedAt !== nextArt.updatedAt;
  state.committedArtifact = nextArt;
  state.editMode = false;

  if (wasStreaming || isUpdateToSameDoc) {
    setLiveStatus('updated', 2600);
    applyLiveDocUpdate(nextArt, { isStreaming: false, highlightDiff: !wasStreaming });
  } else {
    state.openId = nextArt.id;
    state.openArtifact = nextArt;
    setLiveStatus(null);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  state.hostCaps = app.getHostCapabilities() || {};
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
  startLiveSync();
}

init().catch((err) => console.error('Esper Docs init error:', err));
