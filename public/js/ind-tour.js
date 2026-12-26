/**
 * IND Construction — Zero-Dependency Interactive Guided Tour Engine
 * - Safe DOM APIs only (zero innerHTML)
 * - Responsive spotlight cutout + auto-clamped popover (320px -> 4K)
 * - Keyboard navigation: ArrowRight / ArrowLeft / Escape
 * - Auto-skips missing or hidden target elements
 */
(() => {
  const STYLE_ID = 'ind-tour-styles';

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .ind-tour-backdrop {
        position: fixed;
        inset: 0;
        z-index: 99980;
        pointer-events: auto;
        background: rgba(20, 22, 26, 0.56);
        transition: opacity 0.2s ease;
      }
      .ind-tour-ring {
        position: fixed;
        z-index: 99985;
        pointer-events: none;
        border-radius: 12px;
        border: 2.5px solid #f04a23;
        box-shadow: 0 0 0 9999px rgba(20, 22, 26, 0.58), 0 0 0 4px rgba(255, 205, 5, 0.45);
        transition: top 0.24s ease, left 0.24s ease, width 0.24s ease, height 0.24s ease;
      }
      .ind-tour-pop {
        position: fixed;
        z-index: 99990;
        width: min(350px, calc(100vw - 24px));
        background: #ffffff;
        color: #1a1d20;
        border: 1.5px solid #e2e2dc;
        border-top: 4px solid #f04a23;
        border-radius: 14px;
        padding: 16px 16px 14px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.34);
        font-family: 'Fustat', system-ui, -apple-system, sans-serif;
        transition: top 0.22s ease, left 0.22s ease;
      }
      .ind-tour-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
      }
      .ind-tour-badge {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 11px;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #f04a23;
        background: #fff1ed;
        padding: 3px 8px;
        border-radius: 999px;
      }
      .ind-tour-close {
        background: transparent;
        border: 0;
        color: #6b7280;
        font-size: 16px;
        font-weight: 700;
        line-height: 1;
        padding: 2px 6px;
        border-radius: 6px;
        cursor: pointer;
      }
      .ind-tour-close:hover { background: #f3f4f6; color: #1a1d20; }
      .ind-tour-title {
        margin: 0 0 6px;
        font-size: 15.5px;
        font-weight: 800;
        color: #1a1d20;
        line-height: 1.25;
      }
      .ind-tour-body {
        margin: 0 0 12px;
        font-size: 13.5px;
        line-height: 1.48;
        color: #3f444a;
      }
      .ind-tour-progress {
        width: 100%;
        height: 4px;
        background: #ecece6;
        border-radius: 999px;
        overflow: hidden;
        margin-bottom: 12px;
      }
      .ind-tour-progress > i {
        display: block;
        height: 100%;
        background: linear-gradient(90deg, #f04a23, #ffcd05);
        transition: width 0.25s ease;
      }
      .ind-tour-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .ind-tour-skip {
        background: transparent;
        border: 0;
        color: #6b7280;
        font-size: 12.5px;
        font-weight: 700;
        cursor: pointer;
        padding: 6px 4px;
        font-family: inherit;
      }
      .ind-tour-skip:hover { color: #1a1d20; }
      .ind-tour-nav {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ind-tour-btn {
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 800;
        border-radius: 8px;
        padding: 7px 12px;
        cursor: pointer;
        border: 1.5px solid #d5d5ce;
        background: #ffffff;
        color: #1a1d20;
        transition: all 0.15s ease;
      }
      .ind-tour-btn:hover { border-color: #f04a23; }
      .ind-tour-btn.primary {
        background: #f04a23;
        border-color: #f04a23;
        color: #ffffff;
      }
      .ind-tour-btn.primary:hover { background: #d23b18; border-color: #d23b18; }
      .ind-tour-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    `;
    document.head.appendChild(style);
  }

  let activeCleanup = null;

  function storageKey(id) {
    return `ind_tour_seen_${id}`;
  }

  function hasSeen(id) {
    try { return localStorage.getItem(storageKey(id)) === '1'; } catch { return false; }
  }

  function markSeen(id) {
    try { localStorage.setItem(storageKey(id), '1'); } catch {}
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  }

  function start(id, { steps = [], lang = 'es', force = false } = {}) {
    if (!force && hasSeen(id)) return false;
    if (activeCleanup) activeCleanup(false);
    injectStyles();

    const isEn = lang === 'en';
    const labels = isEn
      ? { skip: 'Skip', prev: 'Back', next: 'Next', done: 'Done', close: 'Close tour' }
      : { skip: 'Omitir', prev: 'Anterior', next: 'Siguiente', done: '¡Listo!', close: 'Cerrar guía' };

    const validSteps = steps.filter((s) => {
      if (!s.selector) return true;
      return isVisible(document.querySelector(s.selector));
    });
    if (!validSteps.length) return false;

    let idx = 0;

    const ring = document.createElement('div');
    ring.className = 'ind-tour-ring';
    ring.style.display = 'none';

    const backdrop = document.createElement('div');
    backdrop.className = 'ind-tour-backdrop';
    backdrop.style.display = 'none';

    const pop = document.createElement('div');
    pop.className = 'ind-tour-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-modal', 'true');

    const top = document.createElement('div');
    top.className = 'ind-tour-top';
    const badge = document.createElement('span');
    badge.className = 'ind-tour-badge';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ind-tour-close';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', labels.close);
    top.append(badge, closeBtn);

    const titleEl = document.createElement('h3');
    titleEl.className = 'ind-tour-title';
    const bodyEl = document.createElement('p');
    bodyEl.className = 'ind-tour-body';

    const prog = document.createElement('div');
    prog.className = 'ind-tour-progress';
    const progBar = document.createElement('i');
    prog.appendChild(progBar);

    const foot = document.createElement('div');
    foot.className = 'ind-tour-foot';
    const skipBtn = document.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'ind-tour-skip';
    skipBtn.textContent = labels.skip;

    const nav = document.createElement('div');
    nav.className = 'ind-tour-nav';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'ind-tour-btn';
    prevBtn.textContent = labels.prev;
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'ind-tour-btn primary';
    nav.append(prevBtn, nextBtn);
    foot.append(skipBtn, nav);

    pop.append(top, titleEl, bodyEl, prog, foot);
    document.body.append(backdrop, ring, pop);

    function positionPop(target) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pw = Math.min(350, vw - 24);
      pop.style.width = `${pw}px`;
      const ph = pop.offsetHeight || 190;

      if (!target || !isVisible(target)) {
        ring.style.display = 'none';
        backdrop.style.display = 'block';
        pop.style.left = `${Math.max(12, Math.round((vw - pw) / 2))}px`;
        pop.style.top = `${Math.max(16, Math.round((vh - ph) / 2))}px`;
        return;
      }

      backdrop.style.display = 'none';
      const r = target.getBoundingClientRect();
      const pad = 6;
      ring.style.display = 'block';
      ring.style.top = `${Math.max(4, r.top - pad)}px`;
      ring.style.left = `${Math.max(4, r.left - pad)}px`;
      ring.style.width = `${Math.min(vw - 8, r.width + pad * 2)}px`;
      ring.style.height = `${Math.min(vh - 8, r.height + pad * 2)}px`;

      let left = r.left + r.width / 2 - pw / 2;
      left = Math.max(12, Math.min(vw - pw - 12, left));

      let topPos = r.bottom + 14;
      if (topPos + ph > vh - 12) {
        topPos = r.top - ph - 14;
      }
      if (topPos < 12) {
        topPos = Math.max(12, Math.round((vh - ph) / 2));
      }
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(topPos)}px`;
    }

    function renderStep() {
      const s = validSteps[idx];
      const target = s.selector ? document.querySelector(s.selector) : null;
      if (target && target.scrollIntoView) {
        try { target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch {}
      }
      badge.textContent = `${idx + 1} / ${validSteps.length}`;
      titleEl.textContent = isEn ? (s.titleEn || s.title) : (s.titleEs || s.title);
      bodyEl.textContent = isEn ? (s.bodyEn || s.body) : (s.bodyEs || s.body);
      progBar.style.width = `${Math.round(((idx + 1) / validSteps.length) * 100)}%`;
      prevBtn.disabled = idx === 0;
      nextBtn.textContent = idx === validSteps.length - 1 ? labels.done : labels.next;
      requestAnimationFrame(() => positionPop(target));
      setTimeout(() => positionPop(target), 220);
    }

    function onResize() {
      const s = validSteps[idx];
      const target = s?.selector ? document.querySelector(s.selector) : null;
      positionPop(target);
    }

    function onKey(e) {
      if (e.key === 'Escape') cleanup(true);
      else if (e.key === 'ArrowRight') {
        if (idx < validSteps.length - 1) { idx++; renderStep(); }
        else cleanup(true);
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        idx--; renderStep();
      }
    }

    function cleanup(saveSeen = true) {
      if (saveSeen) markSeen(id);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      ring.remove();
      pop.remove();
      if (activeCleanup === cleanup) activeCleanup = null;
    }

    activeCleanup = cleanup;
    prevBtn.addEventListener('click', () => { if (idx > 0) { idx--; renderStep(); } });
    nextBtn.addEventListener('click', () => {
      if (idx < validSteps.length - 1) { idx++; renderStep(); }
      else cleanup(true);
    });
    skipBtn.addEventListener('click', () => cleanup(true));
    closeBtn.addEventListener('click', () => cleanup(true));
    backdrop.addEventListener('click', () => cleanup(true));
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    document.addEventListener('keydown', onKey);

    renderStep();
    return true;
  }

  window.INDTour = {
    start,
    hasSeen,
    markSeen,
    reset(id) {
      try { localStorage.removeItem(storageKey(id)); } catch {}
    },
  };
})();
