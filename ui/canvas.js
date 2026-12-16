import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  ICONS,
  esc,
  getEsperShareLink,
  downloadBlob,
  artifactToMarkdown,
  exportArtifactHtml,
} from './shared.js';
import {
  buildCanvasMarkup,
  findFrameInCanvas,
  syncCanvasVisualState,
  bindCanvasEvents,
} from './canvas-board.js';
import { buildDocMarkup, bindDocEvents } from './doc-viewer.js';

const app = new App({ name: 'Esper Canvas', version: '2.3.0' }, {});

const state = {
  sessionTabs: [], // only artifacts created/opened in THIS session
  sessionStartedAt: new Date().toISOString(),
  lastRevision: 0,
  activeArtifactId: null,
  activeArtifact: null,
  cache: new Map(),
  frameCache: new Map(),
  hostCaps: {},
  editMode: false,
  tabMenuId: null,
  renamingTabId: null,
  newMenuOpen: false,
  pageMenuOpen: false,
  pageMoreId: null,
  renamingPageId: null,
  askOpen: false,
  shareModalArtifact: null,
  openLinkModalOpen: false,
  openLinkError: '',
  canvasUi: {
    tool: 'select',
    showGrid: false,
    selectedFrameId: null,
    interactiveFrames: new Set(),
    pan: { x: 0, y: 0 },
    zoom: 0.78,
    dragging: false,
    dragStart: { x: 0, y: 0 },
    spaceDown: false,
  },
};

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

function upsertSessionTab(item) {
  if (!item?.id) return;
  const idx = state.sessionTabs.findIndex((t) => t.id === item.id);
  const normalized = {
    id: item.id,
    title: item.title || (item.type === 'doc' ? 'Untitled document' : 'Untitled design'),
    type: item.type === 'doc' ? 'doc' : 'canvas',
    format: item.format || (item.type === 'doc' ? 'doc' : 'canvas'),
    shareLink: item.shareLink || getEsperShareLink(item),
    starred: Boolean(item.starred),
    updatedAt: item.updatedAt || new Date().toISOString(),
  };
  if (idx >= 0) {
    state.sessionTabs[idx] = { ...state.sessionTabs[idx], ...normalized };
  } else {
    state.sessionTabs.push(normalized);
  }
}

function ensurePages(tab) {
  if (!tab) return [];
  if (!Array.isArray(tab.pages) || !tab.pages.length) {
    tab.pages = [{ id: 'page_1', title: 'Page 1', groups: tab.groups || [] }];
    tab.activePageId = 'page_1';
  }
  return tab.pages;
}

function getActivePage(tab) {
  const pages = ensurePages(tab);
  return pages.find((p) => p.id === tab.activePageId) || pages[0] || null;
}

async function resolveFrameHtml(artifactId, frameId) {
  const key = `${artifactId}:${frameId}`;
  if (state.frameCache.has(key)) return state.frameCache.get(key);
  const res = await app.callServerTool({
    name: 'app_get_frame',
    arguments: { artifactId, frameId },
  });
  const html = res?.structuredContent?.html || '';
  if (html) state.frameCache.set(key, html);
  return html;
}

async function loadArtifactById(id) {
  if (!id) {
    state.activeArtifact = null;
    return null;
  }
  const meta = state.sessionTabs.find((a) => a.id === id);
  const cached = state.cache.get(id);
  if (cached && (!meta || cached.updatedAt === meta.updatedAt)) {
    state.activeArtifact = cached;
    return cached;
  }
  try {
    const res = await app.callServerTool({
      name: 'app_get_artifact',
      arguments: { artifactId: id },
    });
    const art = res?.structuredContent?.artifact;
    if (art) {
      state.cache.set(art.id, art);
      upsertSessionTab(art);
      state.activeArtifact = art;
      return art;
    }
  } catch (err) {
    console.error('Load artifact failed:', err);
  }
  return null;
}

let canvasPollTimer = null;
let canvasPollInFlight = false;

async function refreshSessionTabs({ background = false } = {}) {
  if (canvasPollInFlight) return;
  if (
    background &&
    (document.hidden || state.editMode || state.renamingTabId || state.renamingPageId || state.canvasUi.dragging)
  ) {
    return;
  }
  if (!background && !state.sessionTabs.length) return;
  canvasPollInFlight = true;
  try {
    const ids = state.sessionTabs.map((t) => t.id);
    const res = await app.callServerTool({
      name: 'app_get_session_items',
      arguments: {
        ids,
        includeThumbs: false,
        sinceIso: state.sessionStartedAt,
        typeFilter: 'all',
        openId: state.activeArtifactId || undefined,
        openUpdatedAt: state.activeArtifact?.updatedAt || undefined,
        lastRevision: background && state.lastRevision ? state.lastRevision : undefined,
      },
    });
    const sc = res?.structuredContent;
    if (!sc) return;
    if (sc.revision) state.lastRevision = sc.revision;
    if (sc.unchanged) return;

    const items = sc.items;
    if (!Array.isArray(items)) return;

    const itemMap = new Map(items.map((x) => [x.id, x]));
    const prevActive = state.activeArtifact;
    const prevCount = state.sessionTabs.length;

    const nextTabs = [];
    for (const t of state.sessionTabs) {
      if (itemMap.has(t.id)) {
        nextTabs.push({ ...t, ...itemMap.get(t.id) });
        itemMap.delete(t.id);
      }
    }
    for (const fresh of itemMap.values()) {
      if (fresh.type === 'canvas') nextTabs.push(fresh);
    }
    state.sessionTabs = nextTabs;

    if (state.activeArtifactId && !nextTabs.some((t) => t.id === state.activeArtifactId)) {
      state.activeArtifactId = state.sessionTabs[0]?.id ?? null;
      await loadArtifactById(state.activeArtifactId);
      render();
      return;
    }

    if (state.activeArtifactId) {
      if (sc.openArtifact && sc.openArtifact.id === state.activeArtifactId) {
        if (!prevActive || sc.openArtifact.updatedAt !== prevActive.updatedAt) {
          state.cache.set(sc.openArtifact.id, sc.openArtifact);
          upsertSessionTab(sc.openArtifact);
          state.activeArtifact = sc.openArtifact;
          render();
          return;
        }
      } else {
        const latestMeta = nextTabs.find((t) => t.id === state.activeArtifactId);
        if (!prevActive || (latestMeta && latestMeta.updatedAt !== prevActive.updatedAt)) {
          await loadArtifactById(state.activeArtifactId);
          render();
          return;
        }
      }
    } else if (prevCount === 0 && nextTabs.length > 0 && background) {
      const newest = [...nextTabs].sort(
        (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0),
      )[0];
      if (newest) {
        state.activeArtifactId = newest.id;
        await loadArtifactById(newest.id);
        render();
        return;
      }
    }
    renderTopTabsOnly();
  } catch (err) {
    if (!background) console.error('Refresh session tabs failed:', err);
  } finally {
    canvasPollInFlight = false;
  }
}

function startCanvasLiveSync() {
  if (canvasPollTimer) clearInterval(canvasPollTimer);
  canvasPollTimer = setInterval(() => {
    refreshSessionTabs({ background: true });
  }, 1200);
}

async function patchArtifact(artifactId, patch, { activeArtifactId } = {}) {
  try {
    const args = { artifactId, patch, includeThumbs: false };
    if (activeArtifactId !== undefined) args.activeArtifactId = activeArtifactId;
    const res = await app.callServerTool({ name: 'app_patch_artifact', arguments: args });
    const sc = res?.structuredContent;
    if (sc?.artifact) {
      state.cache.set(sc.artifact.id, sc.artifact);
      upsertSessionTab(sc.artifact);
      if (state.activeArtifactId === sc.artifact.id) state.activeArtifact = sc.artifact;
    }
  } catch (err) {
    console.error('Patch failed:', err);
  }
}

async function createBlankTab(type) {
  closeDropdownsInDom();
  try {
    const res = await app.callServerTool({
      name: 'app_create_blank',
      arguments: { type },
    });
    const sc = res?.structuredContent;
    if (sc?.artifact) {
      state.cache.set(sc.artifact.id, sc.artifact);
      upsertSessionTab(sc.indexItem || sc.artifact);
      state.activeArtifactId = sc.artifact.id;
      state.activeArtifact = sc.artifact;
      state.editMode = type === 'doc';
      state.canvasUi.selectedFrameId = null;
      state.canvasUi.pan = { x: 0, y: 0 };
      state.canvasUi.zoom = 0.78;
      render();
      showToast(type === 'doc' ? 'Created new document' : 'Created new design');
    }
  } catch (err) {
    console.error('Create blank failed:', err);
    showToast('Could not create item');
  }
}

async function openByShareLink(rawLink) {
  const link = String(rawLink || '').trim();
  if (!link) {
    state.openLinkError = 'Paste an esper:// link or artifact ID.';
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
    state.cache.set(art.id, art);
    upsertSessionTab(res.structuredContent.indexItem || art);
    state.activeArtifactId = art.id;
    state.activeArtifact = art;
    state.editMode = false;
    state.openLinkModalOpen = false;
    state.openLinkError = '';
    state.canvasUi.selectedFrameId = null;
    state.canvasUi.pan = { x: 0, y: 0 };
    state.canvasUi.zoom = 0.78;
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
    state.cache.set(art.id, art);
    upsertSessionTab(res.structuredContent.indexItem || art);
    state.activeArtifactId = art.id;
    state.activeArtifact = art;
    state.editMode = false;
    state.openLinkModalOpen = false;
    state.openLinkError = '';
    state.canvasUi.selectedFrameId = null;
    state.canvasUi.pan = { x: 0, y: 0 };
    state.canvasUi.zoom = 0.78;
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
    // fallback to browser download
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

function renderOpenLinkError() {
  const el = document.getElementById('open-link-error');
  if (!el) return;
  el.textContent = state.openLinkError || '';
  el.style.display = state.openLinkError ? 'block' : 'none';
}

function positionFixedMenu(triggerEl, menuEl, alignRight = false) {
  if (!triggerEl || !menuEl) return;
  const r = triggerEl.getBoundingClientRect();
  menuEl.style.position = 'fixed';
  menuEl.style.top = `${Math.round(r.bottom + 5)}px`;
  menuEl.style.right = 'auto';
  menuEl.style.left = `${Math.round(r.left)}px`;
  menuEl.classList.add('open');
  const mw = menuEl.offsetWidth || 200;
  let left = alignRight ? r.right - mw : r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));
  menuEl.style.left = `${Math.round(left)}px`;
}

function closeDropdownsInDom() {
  state.tabMenuId = null;
  state.newMenuOpen = false;
  state.pageMenuOpen = false;
  state.pageMoreId = null;
  document.querySelectorAll('.dropdown.open').forEach((d) => d.classList.remove('open'));
}

function buildTabsMarkup() {
  const tabsHtml = state.sessionTabs
    .map((t) => {
      const isActive = state.activeArtifactId === t.id;
      const isRenaming = state.renamingTabId === t.id;
      const isMenuOpen = state.tabMenuId === t.id;
      const isDoc = t.type === 'doc';

      return `
        <div class="tab-wrap">
          <div class="tab ${isActive ? 'active' : ''}" data-tab-id="${esc(t.id)}" title="${esc(t.title)}">
            <span class="tab-icon ${isDoc ? 'glyph-doc' : 'glyph-canvas'}">${isDoc ? ICONS.doc : ICONS.palette}</span>
            ${
              isRenaming
                ? `<input class="tab-rename-input" id="tab-rename-${esc(t.id)}" data-rename-tab="${esc(t.id)}" value="${esc(t.title)}" />`
                : `<span class="tab-title">${esc(t.title)}</span>`
            }
            <button class="tab-action-btn" data-tab-menu="${esc(t.id)}" title="Options">${ICONS.dots}</button>
            <button class="tab-action-btn tab-close" data-close-tab="${esc(t.id)}" title="Close tab">${ICONS.close}</button>
          </div>
          <div class="dropdown tab-dropdown ${isMenuOpen ? 'open' : ''}" data-tab-dropdown="${esc(t.id)}">
            <button class="dropdown-item" data-tab-act="share" data-id="${esc(t.id)}">${ICONS.link}<span>Share</span></button>
            <button class="dropdown-item" data-tab-act="pin" data-id="${esc(t.id)}">${t.starred ? ICONS.pinFilled : ICONS.pin}<span>${t.starred ? 'Unpin' : 'Pin'}</span></button>
            <button class="dropdown-item" data-tab-act="rename" data-id="${esc(t.id)}">${ICONS.edit}<span>Rename</span></button>
            <button class="dropdown-item" data-tab-act="duplicate" data-id="${esc(t.id)}">${ICONS.copy}<span>Duplicate</span></button>
            <button class="dropdown-item" data-tab-act="export" data-id="${esc(t.id)}">${ICONS.share}<span>Export</span></button>
            <div class="dropdown-sep"></div>
            <button class="dropdown-item danger" data-tab-act="delete" data-id="${esc(t.id)}">${ICONS.trash}<span>Delete</span></button>
          </div>
        </div>`;
    })
    .join('');

  return `
    <div class="tabs-scroll">
      ${tabsHtml}
      <div class="menu-wrap">
        <button class="icon-btn plus-tab-btn" id="btn-new-tab" title="New">${ICONS.plus}</button>
        <div class="dropdown new-esper-menu ${state.newMenuOpen ? 'open' : ''}" id="new-tab-menu">
          <div class="dropdown-heading">New</div>
          <button class="dropdown-item" data-new-act="doc">
            <span class="menu-glyph glyph-doc">${ICONS.doc}</span>
            <span>Document</span>
          </button>
          <button class="dropdown-item" data-new-act="canvas">
            <span class="menu-glyph glyph-canvas">${ICONS.palette}</span>
            <span>Design</span>
          </button>
          <div class="dropdown-sep"></div>
          <button class="dropdown-item" data-new-act="open-link">
            <span class="menu-glyph">${ICONS.link}</span>
            <span>Open from link</span>
          </button>
        </div>
      </div>
    </div>`;
}

function renderTopTabsOnly() {
  const topbar = document.getElementById('canvas-topbar');
  if (!topbar) return;
  topbar.innerHTML = buildTabsMarkup();
  bindTopbarEvents();
}

function renderBlankSessionView() {
  return `
    <div class="empty-state blank-session-state">
      <div class="blank-session-title">New Esper session</div>
      <p class="blank-session-sub">Start a blank Design or Document, or open a shared Esper link from another session.</p>
      <div class="blank-session-actions">
        <button class="pill-trigger" id="blank-new-canvas">
          <span class="glyph-canvas" style="display:inline-flex">${ICONS.palette}</span>
          <span>New Design</span>
        </button>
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
}

function buildShareModalMarkup() {
  const art = state.shareModalArtifact;
  if (!art) return '';
  const shareLink = getEsperShareLink(art);
  const typeLabel = art.type === 'doc' ? 'Document' : 'Design';
  return `
    <div class="dialog-backdrop open" id="share-modal-backdrop">
      <div class="dialog-card" role="dialog" aria-label="Share Esper">
        <div class="dialog-header">
          <div class="dialog-title-wrap">
            <span class="${art.type === 'doc' ? 'glyph-doc' : 'glyph-canvas'}" style="display:inline-flex">${art.type === 'doc' ? ICONS.doc : ICONS.palette}</span>
            <h3>Share ${esc(typeLabel)}</h3>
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
              <input class="edit-input" id="open-link-input" placeholder="esper://canvas/... or esper://doc/..." autocomplete="off" />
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

function render() {
  const root = document.getElementById('app');
  const tab = state.activeArtifact;
  const isDoc = tab?.type === 'doc';
  const canMessage = Boolean(state.hostCaps?.message);
  const canContext = Boolean(state.hostCaps?.updateModelContext);

  let subbarHtml = '';
  let activePage = null;

  if (tab && !isDoc) {
    const pages = ensurePages(tab);
    activePage = getActivePage(tab);
    const pagesDropdownRows = pages
      .map((pg) => {
        const isCur = activePage && pg.id === activePage.id;
        const isRenaming = state.renamingPageId === pg.id;
        return `
          <div class="page-row-wrap">
            <div class="page-row ${isCur ? 'active' : ''}" data-select-page="${esc(pg.id)}">
              ${
                isRenaming
                  ? `<input class="tab-rename-input" id="page-rename-${esc(pg.id)}" data-rename-page="${esc(pg.id)}" value="${esc(pg.title)}" />`
                  : `<span class="page-row-label trunc">${esc(pg.title)}</span>`
              }
              <span class="page-row-right">
                ${isCur ? `<span class="page-check">${ICONS.check}</span>` : ''}
                <button class="page-more-btn" data-page-more="${esc(pg.id)}" title="Page options">${ICONS.dots}</button>
              </span>
            </div>
            <div class="dropdown page-sub-menu ${state.pageMoreId === pg.id ? 'open' : ''}" data-page-sub="${esc(pg.id)}">
              <button class="dropdown-item" data-page-act="rename" data-pid="${esc(pg.id)}">${ICONS.edit}<span>Rename</span></button>
              ${
                pages.length > 1
                  ? `<button class="dropdown-item danger" data-page-act="delete" data-pid="${esc(pg.id)}">${ICONS.trash}<span>Delete</span></button>`
                  : ''
              }
            </div>
          </div>`;
      })
      .join('');

    subbarHtml = `
      <div class="subbar">
        <div class="subbar-left">
          <div class="menu-wrap">
            <button class="pill-trigger" id="btn-page-jump">
              <span>${esc(activePage?.title || 'Page 1')}</span>
              ${ICONS.chevron}
            </button>
            <div class="dropdown page-picker-menu ${state.pageMenuOpen ? 'open' : ''}" id="page-jump-menu">
              ${pagesDropdownRows}
              <div class="dropdown-sep"></div>
              <button class="dropdown-item page-new-item" id="btn-new-page">New page</button>
            </div>
          </div>
        </div>
        <div class="subbar-right">
          <button class="pill-trigger" id="btn-share-active" title="Share link or .esper.json">${ICONS.link}<span>Share</span></button>
          <button class="pill-trigger" id="btn-export-active" title="Export to Downloads">${ICONS.share}<span>Export</span></button>
        </div>
      </div>`;
  } else if (tab && isDoc) {
    subbarHtml = `
      <div class="subbar">
        <div class="subbar-left">
          <span class="subbar-caption">Document</span>
        </div>
        <div class="subbar-right">
          <button class="icon-btn ${state.editMode ? 'active' : ''}" id="btn-toggle-doc-edit">
            ${state.editMode ? ICONS.eye : ICONS.edit}
            <span>${state.editMode ? 'Done' : 'Edit'}</span>
          </button>
          <button class="icon-btn" id="btn-copy-doc-md" title="Copy Markdown">${ICONS.copy}</button>
          <button class="pill-trigger" id="btn-share-active" title="Share link or .esper.json">${ICONS.link}<span>Share</span></button>
          <button class="pill-trigger" id="btn-export-active" title="Export to Downloads">${ICONS.share}<span>Export</span></button>
        </div>
      </div>`;
  }

  let bodyHtml = '';
  let pageViewArt = null;

  if (!tab) {
    bodyHtml = renderBlankSessionView();
  } else if (isDoc) {
    const docResult = buildDocMarkup(tab, { editMode: state.editMode });
    bodyHtml = typeof docResult === 'string' ? docResult : docResult.html;
  } else {
    pageViewArt = { ...tab, groups: activePage?.groups || [] };
    bodyHtml = buildCanvasMarkup(pageViewArt, state.canvasUi);
  }

  const sel =
    pageViewArt && state.canvasUi.selectedFrameId
      ? findFrameInCanvas(pageViewArt, state.canvasUi.selectedFrameId)
      : null;
  const contextLabel = isDoc
    ? `Doc: ${tab.title}`
    : sel
      ? `Frame: ${sel.frame.title} (${sel.group.title})`
      : tab
        ? `Canvas: ${tab.title}`
        : 'Esper';

  root.innerHTML = `
    <header class="topbar" id="canvas-topbar">${buildTabsMarkup()}</header>
    ${subbarHtml}
    <main class="workspace-body" id="workspace-body">${bodyHtml}</main>

    ${
      tab
        ? `<div class="ask-popover ${state.askOpen ? 'open' : ''}" id="ask-popover">
            <div class="ask-context-chip">
              <span id="ask-ctx-label">Context: <strong>${esc(contextLabel)}</strong></span>
              <button class="mini-btn" id="btn-close-ask">${ICONS.close}</button>
            </div>
            <textarea class="edit-textarea" id="ask-input" placeholder="${isDoc ? 'Ask Antigravity to write, revise, or expand this document...' : 'Ask Antigravity to refine this screen or add variations...'}" style="min-height:68px"></textarea>
            <div class="ask-actions">
              ${canContext ? `<button class="btn-secondary" id="btn-attach-ctx">Attach context</button>` : ''}
              ${canMessage ? `<button class="btn-primary" id="btn-send-ask">Send</button>` : ''}
            </div>
          </div>
          ${
            !isDoc
              ? `<div class="floating-bar">
                  <button class="tool-btn ${state.canvasUi.tool === 'select' ? 'active' : ''}" id="tool-select" title="Select (V)">${ICONS.cursor}</button>
                  <button class="tool-btn ${state.canvasUi.tool === 'hand' ? 'active' : ''}" id="tool-hand" title="Hand / Pan (H)">${ICONS.hand}</button>
                  ${
                    canMessage || canContext
                      ? `<div class="bar-divider"></div>
                         <button class="tool-btn ask-btn" id="btn-ask-antigravity">${ICONS.sparkle}<span>Ask Antigravity</span></button>`
                      : ''
                  }
                </div>`
              : canMessage || canContext
                ? `<div class="floating-bar compact-bar">
                    <button class="tool-btn ask-btn" id="btn-ask-antigravity">${ICONS.sparkle}<span>Ask Antigravity</span></button>
                  </div>`
                : ''
          }`
        : ''
    }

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

  bindTopbarEvents();
  bindWorkspaceEvents(tab, pageViewArt);
  bindDialogEvents();
}

function bindDialogEvents() {
  // Share modal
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
  document.getElementById('share-link-input')?.addEventListener('click', (e) => {
    e.target.select();
  });
  document.getElementById('btn-export-portable')?.addEventListener('click', () => {
    if (state.shareModalArtifact) exportPortableEsper(state.shareModalArtifact);
  });

  // Open link modal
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

function bindTopbarEvents() {
  document.querySelectorAll('.tab').forEach((el) => {
    el.addEventListener('click', async (e) => {
      if (e.target.closest('.tab-action-btn') || e.target.closest('.tab-rename-input')) return;
      const id = el.dataset.tabId;
      if (id === state.activeArtifactId) return;
      state.activeArtifactId = id;
      state.editMode = false;
      state.canvasUi.selectedFrameId = null;
      state.canvasUi.pan = { x: 0, y: 0 };
      state.canvasUi.zoom = 0.78;
      closeDropdownsInDom();
      await loadArtifactById(id);
      render();
    });
  });

  document.querySelectorAll('[data-tab-menu]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.tabMenu;
      const wasOpen = state.tabMenuId === id;
      closeDropdownsInDom();
      if (!wasOpen) {
        state.tabMenuId = id;
        positionFixedMenu(btn, document.querySelector(`[data-tab-dropdown="${id}"]`), true);
      }
    });
  });

  document.querySelectorAll('[data-tab-act]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const act = btn.dataset.tabAct;
      const id = btn.dataset.id;
      const item = state.sessionTabs.find((a) => a.id === id);
      closeDropdownsInDom();
      if (!item) return;

      if (act === 'share') {
        const full = state.cache.get(id) || (await loadArtifactById(id)) || item;
        state.shareModalArtifact = full;
        render();
      } else if (act === 'pin') {
        item.starred = !item.starred;
        await patchArtifact(id, { starred: item.starred });
        renderTopTabsOnly();
        showToast(item.starred ? 'Pinned' : 'Unpinned');
      } else if (act === 'rename') {
        state.renamingTabId = id;
        renderTopTabsOnly();
        const inp = document.getElementById(`tab-rename-${id}`);
        if (inp) {
          inp.focus();
          inp.select();
        }
      } else if (act === 'duplicate') {
        const res = await app.callServerTool({
          name: 'app_duplicate_artifact',
          arguments: { artifactId: id, includeThumbs: false },
        });
        const dupId = res?.structuredContent?.duplicatedId;
        if (dupId) {
          state.activeArtifactId = dupId;
          await loadArtifactById(dupId);
          render();
          showToast('Duplicated');
        }
      } else if (act === 'export') {
        const full = state.cache.get(id) || (await loadArtifactById(id));
        if (full) await exportViaServer(full);
      } else if (act === 'delete') {
        await app.callServerTool({
          name: 'app_delete_artifact',
          arguments: { artifactId: id, includeThumbs: false },
        });
        state.cache.delete(id);
        state.sessionTabs = state.sessionTabs.filter((t) => t.id !== id);
        if (state.activeArtifactId === id) {
          state.activeArtifactId = state.sessionTabs[0]?.id ?? null;
          await loadArtifactById(state.activeArtifactId);
        }
        render();
        showToast('Deleted');
      }
    });
  });

  if (state.renamingTabId) {
    const inp = document.getElementById(`tab-rename-${state.renamingTabId}`);
    if (inp) {
      const commit = async () => {
        const id = inp.dataset.renameTab;
        const nextTitle = inp.value.trim();
        state.renamingTabId = null;
        if (nextTitle) {
          const item = state.sessionTabs.find((a) => a.id === id);
          if (item && item.title !== nextTitle) {
            item.title = nextTitle;
            if (state.activeArtifact?.id === id) state.activeArtifact.title = nextTitle;
            await patchArtifact(id, { title: nextTitle });
            showToast('Renamed');
          }
        }
        renderTopTabsOnly();
      };
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') {
          state.renamingTabId = null;
          renderTopTabsOnly();
        }
      });
      inp.addEventListener('blur', commit);
    }
  }

  document.querySelectorAll('.tab-close').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.closeTab;
      state.sessionTabs = state.sessionTabs.filter((t) => t.id !== id);
      if (state.activeArtifactId === id) {
        state.activeArtifactId = state.sessionTabs[0]?.id ?? null;
        state.editMode = false;
        await loadArtifactById(state.activeArtifactId);
      }
      render();
    });
  });

  document.getElementById('btn-new-tab')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = state.newMenuOpen;
    closeDropdownsInDom();
    if (!wasOpen) {
      state.newMenuOpen = true;
      positionFixedMenu(e.currentTarget, document.getElementById('new-tab-menu'), false);
    }
  });

  document.querySelectorAll('[data-new-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.newAct;
      closeDropdownsInDom();
      if (act === 'canvas') {
        createBlankTab('canvas');
      } else if (act === 'doc') {
        createBlankTab('doc');
      } else if (act === 'open-link') {
        state.openLinkError = '';
        state.openLinkModalOpen = true;
        render();
      }
    });
  });
}

function bindWorkspaceEvents(tab, pageViewArt) {
  document.getElementById('btn-close-modal')?.addEventListener('click', closeFullscreenModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeFullscreenModal();
  });

  // Blank session buttons
  if (!tab) {
    document.getElementById('blank-new-canvas')?.addEventListener('click', () => createBlankTab('canvas'));
    document.getElementById('blank-new-doc')?.addEventListener('click', () => createBlankTab('doc'));
    document.getElementById('blank-open-link')?.addEventListener('click', () => {
      state.openLinkError = '';
      state.openLinkModalOpen = true;
      render();
    });
    return;
  }

  const body = document.getElementById('workspace-body');
  const isDoc = tab.type === 'doc';

  document.getElementById('btn-share-active')?.addEventListener('click', () => {
    state.shareModalArtifact = tab;
    render();
  });

  document.getElementById('btn-export-active')?.addEventListener('click', () => {
    exportViaServer(tab);
  });

  if (isDoc) {
    document.getElementById('btn-toggle-doc-edit')?.addEventListener('click', () => {
      state.editMode = !state.editMode;
      render();
    });
    document.getElementById('btn-copy-doc-md')?.addEventListener('click', () => {
      copyText(artifactToMarkdown(tab), 'Copied Markdown');
    });
    if (body) {
      bindDocEvents(body, tab, {
        editMode: state.editMode,
        onPatch: (patch) => patchArtifact(tab.id, patch),
        onReRender: () => render(),
        onExpandVisual: openFullscreenModal,
      });
    }
  } else {
    // [Page 1 ▾] switcher
    document.getElementById('btn-page-jump')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = state.pageMenuOpen;
      closeDropdownsInDom();
      if (!wasOpen) {
        state.pageMenuOpen = true;
        positionFixedMenu(e.currentTarget, document.getElementById('page-jump-menu'), false);
      }
    });

    document.querySelectorAll('[data-select-page]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.page-more-btn') || e.target.closest('.tab-rename-input')) return;
        e.stopPropagation();
        const pid = row.dataset.selectPage;
        tab.activePageId = pid;
        state.pageMenuOpen = false;
        state.pageMoreId = null;
        state.canvasUi.pan = { x: 0, y: 0 };
        state.canvasUi.selectedFrameId = null;
        patchArtifact(tab.id, { activePageId: pid, pages: tab.pages });
        render();
      });
    });

    document.querySelectorAll('[data-page-more]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pid = btn.dataset.pageMore;
        const wasOpen = state.pageMoreId === pid;
        document.querySelectorAll('.page-sub-menu.open').forEach((m) => m.classList.remove('open'));
        state.pageMoreId = wasOpen ? null : pid;
        if (!wasOpen) {
          positionFixedMenu(btn, document.querySelector(`[data-page-sub="${pid}"]`), false);
        }
      });
    });

    document.querySelectorAll('[data-page-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = btn.dataset.pageAct;
        const pid = btn.dataset.pid;
        const pages = ensurePages(tab);
        state.pageMoreId = null;
        if (act === 'rename') {
          state.renamingPageId = pid;
          state.pageMenuOpen = true;
          render();
          positionFixedMenu(
            document.getElementById('btn-page-jump'),
            document.getElementById('page-jump-menu'),
            false,
          );
          const inp = document.getElementById(`page-rename-${pid}`);
          if (inp) {
            inp.focus();
            inp.select();
          }
        } else if (act === 'delete' && pages.length > 1) {
          tab.pages = pages.filter((p) => p.id !== pid);
          if (tab.activePageId === pid) tab.activePageId = tab.pages[0].id;
          state.pageMenuOpen = false;
          patchArtifact(tab.id, { pages: tab.pages, activePageId: tab.activePageId });
          render();
          showToast('Deleted page');
        }
      });
    });

    if (state.renamingPageId) {
      const inp = document.getElementById(`page-rename-${state.renamingPageId}`);
      if (inp) {
        const commit = () => {
          const pid = inp.dataset.renamePage;
          const next = inp.value.trim();
          state.renamingPageId = null;
          const pg = ensurePages(tab).find((p) => p.id === pid);
          if (pg && next) {
            pg.title = next;
            patchArtifact(tab.id, { pages: tab.pages });
          }
          state.pageMenuOpen = false;
          render();
        };
        inp.addEventListener('click', (e) => e.stopPropagation());
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') {
            state.renamingPageId = null;
            state.pageMenuOpen = false;
            render();
          }
        });
        inp.addEventListener('blur', commit);
      }
    }

    document.getElementById('btn-new-page')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const pages = ensurePages(tab);
      const newPage = { id: `page_${Date.now().toString(36)}`, title: `Page ${pages.length + 1}`, groups: [] };
      pages.push(newPage);
      tab.activePageId = newPage.id;
      state.pageMenuOpen = false;
      state.canvasUi.pan = { x: 0, y: 0 };
      patchArtifact(tab.id, { pages: tab.pages, activePageId: newPage.id });
      render();
      showToast(`Created ${newPage.title}`);
    });

    if (body && pageViewArt) {
      bindCanvasEvents(body, pageViewArt, state.canvasUi, {
        onSelectionChange: (fid) => {
          const sel = fid ? findFrameInCanvas(pageViewArt, fid) : null;
          const lbl = document.getElementById('ask-ctx-label');
          if (lbl) {
            lbl.innerHTML = `Context: <strong>${esc(sel ? `Frame: ${sel.frame.title} (${sel.group.title})` : `Canvas: ${tab.title}`)}</strong>`;
          }
        },
        onExpandFrame: openFullscreenModal,
        onToast: showToast,
        onResolveFrameHtml: resolveFrameHtml,
      });

      document.getElementById('tool-select')?.addEventListener('click', () => {
        state.canvasUi.tool = 'select';
        document.getElementById('tool-select')?.classList.add('active');
        document.getElementById('tool-hand')?.classList.remove('active');
        syncCanvasVisualState(body, state.canvasUi);
      });
      document.getElementById('tool-hand')?.addEventListener('click', () => {
        state.canvasUi.tool = 'hand';
        document.getElementById('tool-hand')?.classList.add('active');
        document.getElementById('tool-select')?.classList.remove('active');
        syncCanvasVisualState(body, state.canvasUi);
      });
    }
  }

  // Ask Antigravity
  document.getElementById('btn-ask-antigravity')?.addEventListener('click', () => {
    state.askOpen = !state.askOpen;
    document.getElementById('ask-popover')?.classList.toggle('open', state.askOpen);
    if (state.askOpen) document.getElementById('ask-input')?.focus();
  });
  document.getElementById('btn-close-ask')?.addEventListener('click', () => {
    state.askOpen = false;
    document.getElementById('ask-popover')?.classList.remove('open');
  });

  const buildContextText = () => {
    const shareLink = getEsperShareLink(tab);
    if (isDoc) {
      return `Active Esper Doc:\n- Title: "${tab.title}" (artifactId=${tab.id}, link=${shareLink})`;
    }
    if (pageViewArt && state.canvasUi.selectedFrameId) {
      const sel = findFrameInCanvas(pageViewArt, state.canvasUi.selectedFrameId);
      if (sel) {
        return `Selected Esper Canvas frame:\n- Canvas: "${tab.title}" (artifactId=${tab.id}, link=${shareLink})\n- Group: "${sel.group.title}"\n- Frame: "${sel.frame.title}" (frameId=${sel.frame.id}, ${sel.frame.width}x${sel.frame.height})`;
      }
    }
    return `Active Esper Canvas:\n- Canvas: "${tab.title}" (artifactId=${tab.id}, link=${shareLink})`;
  };

  document.getElementById('btn-attach-ctx')?.addEventListener('click', async () => {
    try {
      const sel =
        pageViewArt && state.canvasUi.selectedFrameId
          ? findFrameInCanvas(pageViewArt, state.canvasUi.selectedFrameId)
          : null;
      const label = sel ? `Canvas: ${sel.frame.title}` : tab.title;
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: buildContextText(),
            _meta: { 'com.google.antigravity/ui': { label } },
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
        content: [{ type: 'text', text: `${buildContextText()}\n\nUser request: ${prompt}` }],
      });
      if (inp) inp.value = '';
      state.askOpen = false;
      document.getElementById('ask-popover')?.classList.remove('open');
      showToast('Sent to Antigravity');
    } catch {
      showToast('Could not send message');
    }
  });
}

window.addEventListener('click', () => closeDropdownsInDom());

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
  const body = document.getElementById('workspace-body');
  const isCanvasActive = state.activeArtifact && state.activeArtifact.type === 'canvas';

  if (e.code === 'Space' && !state.canvasUi.spaceDown && isCanvasActive) {
    state.canvasUi.spaceDown = true;
    if (body) syncCanvasVisualState(body, state.canvasUi);
  } else if ((e.key === 'v' || e.key === 'V') && isCanvasActive) {
    state.canvasUi.tool = 'select';
    document.getElementById('tool-select')?.classList.add('active');
    document.getElementById('tool-hand')?.classList.remove('active');
    if (body) syncCanvasVisualState(body, state.canvasUi);
  } else if ((e.key === 'h' || e.key === 'H') && isCanvasActive) {
    state.canvasUi.tool = 'hand';
    document.getElementById('tool-hand')?.classList.add('active');
    document.getElementById('tool-select')?.classList.remove('active');
    if (body) syncCanvasVisualState(body, state.canvasUi);
  } else if (e.key === 'Escape') {
    closeFullscreenModal();
    closeDropdownsInDom();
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
    }
  }
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && state.canvasUi.spaceDown) {
    state.canvasUi.spaceDown = false;
    const body = document.getElementById('workspace-body');
    if (body) syncCanvasVisualState(body, state.canvasUi);
  }
});

window.addEventListener('focus', () => refreshSessionTabs());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshSessionTabs();
});

app.ontoolresult = async (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;

  // Only open an artifact if the tool explicitly created, updated, imported, or linked one!
  const openedId = sc.openedArtifactId || null;
  if (!openedId) {
    render();
    return;
  }

  if (sc.indexItem) upsertSessionTab(sc.indexItem);
  state.activeArtifactId = openedId;
  state.editMode = false;

  if (sc.activeArtifact && sc.activeArtifact.id === openedId) {
    state.cache.set(sc.activeArtifact.id, sc.activeArtifact);
    upsertSessionTab(sc.activeArtifact);
    state.activeArtifact = sc.activeArtifact;
    render();
  } else {
    await loadArtifactById(openedId);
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
  startCanvasLiveSync();
}

init().catch((err) => console.error('Esper Canvas init error:', err));
