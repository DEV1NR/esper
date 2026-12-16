import { ICONS, esc, downloadHtml } from './shared.js';

/**
 * Reusable zero-flicker pan/zoom multi-artboard Canvas engine.
 * Used in both Replicant Canvas and Replicant Artifact (when clicking a canvas card).
 */
export function buildCanvasMarkup(artifact, uiState) {
  const groupsHtml = (artifact.groups || [])
    .map((g) => {
      const framesHtml = (g.frames || [])
        .map((f) => {
          const vw = f.width || 960;
          const vh = f.height || 600;
          const targetW = vw <= 460 ? 240 : 410;
          const scale = targetW / vw;
          const boxW = Math.round(vw * scale);
          const boxH = Math.round(vh * scale);
          const isSelected = uiState.selectedFrameId === f.id;
          const isInteractive = uiState.interactiveFrames.has(f.id);

          const initialHtml =
            f.html ||
            (f.lazyHtml
              ? '<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#faf9f5;color:#888;font-size:13px">Loading screen...</body></html>'
              : '');

          return `
            <div class="artboard ${isSelected ? 'selected' : ''} ${isInteractive ? 'interactive' : ''}" data-frame-id="${esc(f.id)}">
              <div class="artboard-header" style="width:${boxW}px">
                <span class="artboard-title" title="${esc(f.title)}">${esc(f.title)}</span>
                <div class="artboard-actions">
                  <button class="mini-btn ${isInteractive ? 'active' : ''}" data-act="play" data-frame-id="${esc(f.id)}" title="Interact with screen">${ICONS.play}</button>
                  <button class="mini-btn" data-act="expand" data-frame-id="${esc(f.id)}" title="Fullscreen">${ICONS.expand}</button>
                </div>
              </div>
              <div class="artboard-frame-wrap" style="width:${boxW}px;height:${boxH}px">
                <div class="artboard-shield" data-select-frame="${esc(f.id)}"></div>
                <iframe
                  class="artboard-iframe"
                  data-iframe-id="${esc(f.id)}"
                  style="width:${vw}px;height:${vh}px;transform:scale(${scale})"
                  srcdoc="${esc(initialHtml)}"
                  sandbox="allow-scripts"
                ></iframe>
              </div>
              ${f.notes ? `<div class="artboard-note" style="width:${boxW}px">${esc(f.notes)}</div>` : ''}
            </div>`;
        })
        .join('');

      return `
        <section class="canvas-group" id="grp-${esc(g.id)}">
          <h2 class="canvas-group-title">${esc(g.title)}</h2>
          <div class="frames-grid">${framesHtml}</div>
        </section>`;
    })
    .join('');

  return `
    <div class="canvas-viewport ${uiState.showGrid ? 'show-grid' : ''} ${uiState.tool === 'hand' || uiState.spaceDown ? 'pan-mode' : ''}" id="canvas-viewport">
      <div class="canvas-stage" id="canvas-stage" style="transform:translate(${uiState.pan.x}px, ${uiState.pan.y}px) scale(${uiState.zoom})">
        ${groupsHtml || '<div class="empty-state"><p>Empty canvas board</p></div>'}
      </div>
    </div>`;
}

export function findFrameInCanvas(artifact, frameId) {
  for (const g of artifact?.groups || []) {
    const f = (g.frames || []).find((x) => x.id === frameId);
    if (f) return { group: g, frame: f };
  }
  return null;
}

/**
 * Updates visual states (selection, interactive mode, pan/zoom, dot grid, cursor)
 * WITHOUT rebuilding DOM or reloading iframes!
 */
export function syncCanvasVisualState(container, uiState) {
  const viewport = container.querySelector('#canvas-viewport');
  if (!viewport) return;
  viewport.classList.toggle('show-grid', Boolean(uiState.showGrid));
  viewport.classList.toggle('pan-mode', uiState.tool === 'hand' || uiState.spaceDown);

  const stage = container.querySelector('#canvas-stage');
  if (stage) {
    stage.style.transform = `translate(${uiState.pan.x}px, ${uiState.pan.y}px) scale(${uiState.zoom})`;
  }

  container.querySelectorAll('.artboard').forEach((ab) => {
    const fid = ab.dataset.frameId;
    ab.classList.toggle('selected', uiState.selectedFrameId === fid);
    const interactive = uiState.interactiveFrames.has(fid);
    ab.classList.toggle('interactive', interactive);
    const playBtn = ab.querySelector('[data-act="play"]');
    if (playBtn) playBtn.classList.toggle('active', interactive);
  });

  const zl = document.querySelector('.zoom-label');
  if (zl) zl.textContent = `${Math.round(uiState.zoom * 100)}%`;
}

export function bindCanvasEvents(container, artifact, uiState, callbacks = {}) {
  const { onSelectionChange, onExpandFrame, onToast, onResolveFrameHtml } = callbacks;
  const viewport = container.querySelector('#canvas-viewport');
  if (!viewport) return;

  // Hydrate lazy frames in parallel without blocking initial render
  if (onResolveFrameHtml) {
    const lazyFrames = [];
    for (const g of artifact.groups || []) {
      for (const f of g.frames || []) {
        if (f.lazyHtml && !f.html) lazyFrames.push(f);
      }
    }
    if (lazyFrames.length) {
      const CONCURRENCY = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < lazyFrames.length) {
          const frame = lazyFrames[cursor++];
          try {
            const html = await onResolveFrameHtml(artifact.id, frame.id);
            if (html) {
              frame.html = html;
              const ifr = container.querySelector(`[data-iframe-id="${frame.id}"]`);
              if (ifr) ifr.srcdoc = html;
            }
          } catch (err) {
            console.error('Lazy frame load error:', frame.id, err);
          }
        }
      };
      for (let i = 0; i < Math.min(CONCURRENCY, lazyFrames.length); i++) runWorker();
    }
  }

  viewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const delta = e.deltaY < 0 ? 0.1 : -0.1;
        uiState.zoom = Math.min(2.4, Math.max(0.3, +(uiState.zoom + delta).toFixed(2)));
      } else {
        uiState.pan.x -= e.deltaX;
        uiState.pan.y -= e.deltaY;
      }
      syncCanvasVisualState(container, uiState);
    },
    { passive: false },
  );

  viewport.addEventListener('pointerdown', (e) => {
    const isPan = uiState.tool === 'hand' || uiState.spaceDown || e.button === 1;
    if (isPan) {
      uiState.dragging = true;
      uiState.dragStart = { x: e.clientX - uiState.pan.x, y: e.clientY - uiState.pan.y };
      viewport.classList.add('panning');
      viewport.setPointerCapture(e.pointerId);
    } else if (e.target === viewport || e.target.id === 'canvas-stage') {
      if (uiState.selectedFrameId !== null) {
        uiState.selectedFrameId = null;
        syncCanvasVisualState(container, uiState);
        onSelectionChange?.(null);
      }
    }
  });

  viewport.addEventListener('pointermove', (e) => {
    if (!uiState.dragging) return;
    uiState.pan.x = e.clientX - uiState.dragStart.x;
    uiState.pan.y = e.clientY - uiState.dragStart.y;
    syncCanvasVisualState(container, uiState);
  });

  const endDrag = () => {
    if (!uiState.dragging) return;
    uiState.dragging = false;
    viewport.classList.remove('panning');
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);

  container.querySelectorAll('[data-select-frame]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (uiState.tool === 'hand' || uiState.spaceDown) return;
      e.stopPropagation();
      uiState.selectedFrameId = el.dataset.selectFrame;
      syncCanvasVisualState(container, uiState);
      onSelectionChange?.(uiState.selectedFrameId);
    });
  });

  container.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.act;
      const found = findFrameInCanvas(artifact, btn.dataset.frameId);
      if (!found) return;
      const { frame } = found;
      if (act === 'download') {
        downloadHtml(`${frame.title}.html`, frame.html, onToast);
      } else if (act === 'reload') {
        const ifr = container.querySelector(`[data-iframe-id="${frame.id}"]`);
        if (ifr) ifr.srcdoc = frame.html;
        onToast?.(`Reloaded ${frame.title}`);
      } else if (act === 'play') {
        if (uiState.interactiveFrames.has(frame.id)) uiState.interactiveFrames.delete(frame.id);
        else uiState.interactiveFrames.add(frame.id);
        syncCanvasVisualState(container, uiState);
      } else if (act === 'expand') {
        onExpandFrame?.(frame.title, frame.html);
      }
    });
  });
}
