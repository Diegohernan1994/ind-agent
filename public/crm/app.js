(() => {
  const STAGES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'];
  const DEFAULT_KANBAN_STAGES = ['new', 'qualified', 'won', 'lost'];
  const KANBAN_PREFS_KEY = 'swift_crm_kanban_prefs';
  const loadKanbanPrefs = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(KANBAN_PREFS_KEY) || 'null');
      if (saved && Array.isArray(saved.stages) && saved.stages.length) {
        return {
          stages: STAGES.filter((s) => saved.stages.includes(s)),
          fields: {
            value: saved.fields?.value !== false,
            priority: saved.fields?.priority !== false,
            source: Boolean(saved.fields?.source),
          },
        };
      }
    } catch {
      // ignore storage errors
    }
    return {
      stages: [...DEFAULT_KANBAN_STAGES],
      fields: { value: true, priority: true, source: false },
    };
  };
  const saveKanbanPrefs = (prefs) => {
    try {
      localStorage.setItem(KANBAN_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage errors
    }
  };
  const kanbanPrefs = loadKanbanPrefs();
  const TAB_TITLE_KEYS = {
    agent: 'nav_agent',
    'rep-panels': 'nav_rep_panels',
    conversations: 'nav_conversations',
    overview: 'nav_overview',
    leads: 'nav_leads',
    pipeline: 'nav_pipeline',
    team: 'nav_team',
    'crm-analytics': 'nav_crm_analytics',
    'web-analytics': 'nav_web_analytics',
    webhooks: 'nav_webhooks',
    tasks: 'nav_tasks',
    audit: 'nav_audit',
    support: 'nav_support',
  };

  const t = (key, vars) => (window.SwiftI18n ? window.SwiftI18n.t(key, vars) : key);
  const stageLabel = (st) => t(`st_${st}`);
  const priorityLabel = (pr) => t(`pr_${pr}`);
  const sourceLabel = (src) => t(`src_${src}`);

  const state = {
    authenticated: false,
    setupAllowed: false,
    csrfToken: '',
    voiceMode: 'browser',
    activeTab: 'agent',
    user: null,
    copilotHistory: [],
    repPanels: [],
    activeRepPanelId: '',
    convData: { logged_in: [], guests: [], total_messages: 0 },
    convMode: 'logged_in',
    convSelected: null,
    leads: [],
    board: [],
    reps: [],
    chatFlow: null,
    leadPage: 1,
    leadTotal: 0,
    pageSize: 50,
    selectedLeadId: null,
    chatContext: null,
    chatBusy: false,
    recording: false,
    mediaRecorder: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function el(tag, attrs = {}, text = '') {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    if (text) node.textContent = text;
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtMoney(v) {
    const num = Number(v || 0);
    return '$' + num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function fmtDwell(sec) {
    const s = Math.round(Number(sec || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${rem}s`;
  }

  function fmtCaTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const ca = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).format(d);
    const utc = d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    return `${ca} (${utc})`;
  }

  function telHref(phone) {
    const cleaned = String(phone || '').replace(/[^\d+]/g, '');
    return cleaned ? `tel:${cleaned}` : '#';
  }

  async function logCallClick(leadId) {
    const { res, data } = await api(`/api/crm/leads/${leadId}/call-click`, { method: 'POST' });
    if (res.ok && data?.ok) {
      await refreshAll();
      if (state.selectedLeadId === leadId) await openLeadDrawer(leadId);
    }
  }

  function makePhoneCell(lead) {
    const td = el('td');
    const wrap = el('div', { class: 'phone-cell' });
    if (lead.phone) {
      const a = el('a', { class: 'call-link', href: telHref(lead.phone) }, `☎ ${lead.phone}`);
      a.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void logCallClick(lead.id);
      });
      wrap.appendChild(a);
    } else {
      wrap.appendChild(el('span', { class: 'muted' }, t('no_phone_listed')));
    }
    const clicks = Number(lead.call_clicks || 0);
    wrap.appendChild(
      el(
        'span',
        { class: `call-count${clicks > 0 ? ' called' : ''}` },
        clicks > 0 ? t('call_clicks_count', { n: clicks }) : t('call_clicks_zero')
      )
    );
    td.appendChild(wrap);
    return td;
  }

  function updateDynamicLabels() {
    $('#page-title').textContent = t(TAB_TITLE_KEYS[state.activeTab] || 'nav_overview');
    updateAgentHeader();
    selectResponseMode(responseMode);

    if (!state.authenticated) {
      const forgotBtn = $('#auth-forgot-link');
      if (state.setupAllowed) {
        $('#auth-mode-pill').textContent = t('auth_pill_setup');
        $('#auth-title').textContent = t('auth_title_setup');
        $('#auth-subtitle').textContent = t('auth_sub_setup');
        $('#auth-fullname-wrap').hidden = false;
        $('#auth-submit').textContent = t('auth_btn_setup');
        if (forgotBtn) forgotBtn.hidden = true;
      } else {
        $('#auth-mode-pill').textContent = t('auth_pill_login');
        $('#auth-title').textContent = t('auth_title_login');
        $('#auth-subtitle').textContent = t('auth_sub_login');
        $('#auth-fullname-wrap').hidden = true;
        $('#auth-submit').textContent = t('auth_btn_login');
        if (forgotBtn) forgotBtn.hidden = false;
      }
    }
  }

  async function api(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase()) && state.csrfToken) {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    const res = await fetch(path, { credentials: 'same-origin', ...options, headers });
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('application/json')) {
      const data = await res.json();
      return { res, data };
    }
    return { res, data: null };
  }

  // ---------- Language Switcher ----------

  $$('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      window.SwiftI18n?.setLang(btn.dataset.lang);
    });
  });

  window.addEventListener('swift-crm-lang-change', async () => {
    updateDynamicLabels();
    renderChatControls();
    renderSupportPreviews();
    if (state.authenticated) {
      renderLeadsTable();
      renderKanban();
      renderOverviewLeads();
      populateTaskLeadSelect();
      renderRepPanelsGrid();
      renderConversationsList();
      if (state.activeTab === 'audit') void loadAuditLogs();
      if (state.activeRepPanelId && !$('#rep-panel-chat-view')?.hidden) {
        const activePanel = state.repPanels.find((r) => r.id === state.activeRepPanelId);
        if (activePanel) {
          renderRepPanelHeader(activePanel);
          void refreshRepPanelActivity(activePanel.id, { preserveChat: true });
        }
      }
      if (state.convSelected) {
        void openAgentConversation(state.convSelected.kind, state.convSelected.id);
      }
      await Promise.all([loadAnalytics(), loadWebhooks(), loadTasks(), loadTeam(), loadSupport()]);
      if (state.selectedLeadId) await openLeadDrawer(state.selectedLeadId);
    }
  });

  // ---------- Auth ----------

  async function checkAuth() {
    const { data } = await api('/api/crm/auth/me');
    if (!data) return;
    state.authenticated = Boolean(data.authenticated);
    state.setupAllowed = Boolean(data.setupAllowed);
    state.csrfToken = data.csrfToken || '';
    state.voiceMode = data.voiceMode || 'browser';

    window.SwiftI18n?.applyStaticTranslations();

    if (pendingCrmResetToken) {
      $('#app-view').hidden = true;
      $('#auth-view').hidden = false;
      showCrmAuthSubForm('reset');
      updateDynamicLabels();
      return;
    }

    if (state.authenticated) {
      state.user = data.user || null;
      const isAdminUser = isAdminRole();
      for (const node of $$('#drawer-delete-btn,#export-csv-btn,#export-json-btn,#open-copilot-top,.agent-sound')) node.hidden=!isAdminUser;
      $('#drawer-edit-form').elements.assigned_to.disabled=!isAdminUser;
      $('#review-memories').hidden=!isAdminUser;
      $('#rp-archive').hidden=!isAdminUser;
      $('#auth-view').hidden = true;
      $('#app-view').hidden = false;
      $('#user-name').textContent = state.user?.full_name || state.user?.username || 'Admin';
      $('#tenant-label').textContent = data.tenant?.name || 'IND Construction';
      $$('.nav-item').forEach((btn) => {
        const restricted = ['agent', 'conversations', 'crm-analytics', 'web-analytics', 'webhooks', 'team', 'audit', 'overview'].includes(btn.dataset.tab);
        btn.hidden = !isAdminUser && restricted;
      });
      if (!isAdminUser) {
        switchTab('rep-panels');
      }
      updateDynamicLabels();
      await refreshAll();
    } else {
      state.user = null;
      state.repPanels = [];
      state.activeRepPanelId = '';
      $('#app-view').hidden = true;
      $('#auth-view').hidden = false;
      const urlRep = getUrlRepParam();
      if (urlRep && $('#auth-username') && !$('#auth-username').value) {
        $('#auth-username').value = urlRep;
      }
      updateDynamicLabels();
    }
  }

  // currentTarget is cleared after a submit handler yields. Keep the form reference
  // and never clear the fields until the server confirms the write.
  function bindSave(selector, save, afterSave, confirmMsg = null) {
    const form = $(selector);
    const button = form.querySelector('button[type=submit]');
    const message = form.querySelector('output') || el('output', { class: 'form-error', 'aria-live': 'polite' });
    if (!message.parentNode) form.appendChild(message);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      const fd = new FormData(form);
      if (confirmMsg) {
        const prompt = typeof confirmMsg === 'function' ? confirmMsg(fd) : confirmMsg;
        if (prompt && !window.confirm(prompt)) return;
      }
      button.disabled = true;
      message.textContent = '';
      let saved = false;
      try {
        const result = await save(fd);
        if (!result?.res.ok || !result.data?.ok) {
          message.textContent = result?.data?.error || t('save_failed');
          return;
        }
        saved = true;
        const target = result.data.note?.lead_id || result.data.lead?.id;
        if (selector !== '#drawer-edit-form' && (selector !== '#drawer-note-form' || target === state.selectedLeadId)) form.reset();
        await afterSave(result.data);
      } catch {
        message.textContent = t(saved ? 'refresh_failed' : 'save_failed');
      } finally {
        button.disabled = false;
      }
    });
  }

  let pendingCrmResetToken = new URLSearchParams(window.location.search).get('reset_token') || '';
  function showCrmAuthSubForm(which) {
    const mainForm = $('#auth-form');
    const forgotForm = $('#auth-forgot-form');
    const resetForm = $('#auth-reset-form');
    if (mainForm) mainForm.hidden = which !== 'main';
    if (forgotForm) forgotForm.hidden = which !== 'forgot';
    if (resetForm) resetForm.hidden = which !== 'reset';
  }
  $('#auth-forgot-link')?.addEventListener('click', () => {
    const src = $('#auth-username')?.value?.trim() || '';
    if (src && $('#auth-forgot-email')) $('#auth-forgot-email').value = src;
    if ($('#auth-forgot-status')) $('#auth-forgot-status').textContent = '';
    showCrmAuthSubForm('forgot');
  });
  $('#auth-forgot-back')?.addEventListener('click', () => showCrmAuthSubForm('main'));
  $('#auth-reset-back')?.addEventListener('click', () => {
    pendingCrmResetToken = '';
    const nextParams = new URLSearchParams(window.location.search);
    nextParams.delete('reset_token');
    const qs = nextParams.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : ''));
    showCrmAuthSubForm('main');
    void checkAuth();
  });
  $('#auth-forgot-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#auth-forgot-submit');
    const out = $('#auth-forgot-status');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    if (out) out.textContent = '';
    try {
      const lang = window.SwiftI18n?.getLang?.() === 'en' ? 'en' : 'es';
      const { res, data } = await api('/api/crm/auth/forgot', {
        method: 'POST',
        body: JSON.stringify({ email: $('#auth-forgot-email')?.value?.trim() || '', lang }),
      });
      if (out) {
        out.style.color = res.ok && data?.ok ? '#047857' : '';
        const note = data?.emailConfigured === false
          ? say(' (Nota: RESEND_API_KEY aún no está configurado.)', ' (Note: RESEND_API_KEY is not configured yet.)')
          : '';
        out.textContent = (data?.message || data?.error || t('save_failed')) + note;
      }
    } catch {
      if (out) out.textContent = t('save_failed');
    } finally {
      btn.disabled = false;
    }
  });
  $('#auth-reset-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#auth-reset-submit');
    const out = $('#auth-reset-status');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    if (out) out.textContent = '';
    try {
      const lang = window.SwiftI18n?.getLang?.() === 'en' ? 'en' : 'es';
      const { res, data } = await api('/api/crm/auth/reset', {
        method: 'POST',
        body: JSON.stringify({
          token: pendingCrmResetToken,
          password: $('#auth-reset-password')?.value || '',
          lang,
        }),
      });
      if (out) {
        out.style.color = res.ok && data?.ok ? '#047857' : '';
        out.textContent = data?.message || data?.error || t('save_failed');
      }
      if (res.ok && data?.ok) {
        pendingCrmResetToken = '';
        const nextParams = new URLSearchParams(window.location.search);
        nextParams.delete('reset_token');
        const qs = nextParams.toString();
        window.history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : ''));
        $('#auth-reset-form')?.reset();
        setTimeout(() => {
          showCrmAuthSubForm('main');
          void checkAuth();
        }, 1200);
      }
    } catch {
      if (out) out.textContent = t('save_failed');
    } finally {
      btn.disabled = false;
    }
  });

  bindSave('#auth-form', fd => api(state.setupAllowed ? '/api/crm/auth/setup' : '/api/crm/auth/login', {
    method: 'POST',
    body: JSON.stringify(Object.fromEntries(fd)),
  }), checkAuth);

  $('#logout-btn').addEventListener('click', async () => {
    await api('/api/crm/auth/logout', { method: 'POST' });
    reviewDialog.close();
    clear(reviewList);
    state.authenticated = false;
    state.csrfToken = '';
    drawerRequest++;
    draftRequest++;
    state.selectedLeadId = null;
    $('#lead-drawer').hidden = true;
    resetConversation();
    selectResponseMode('auto');
    $('#copilot-autospeak').checked = false;
    await checkAuth();
  });

  // ---------- Tabs ----------

  function switchTab(tab, opts = {}) {
    if (!TAB_TITLE_KEYS[tab] || (!isAdminRole() && !['rep-panels','leads','tasks','pipeline','support'].includes(tab))) return;
    closeAgentPopover();
    if (tab !== 'agent' && (state.recording || recognition || micPending)) {
      chatTurn++;
      stopDictation();
    }
    const clickingSameRepPanels = tab === 'rep-panels' && state.activeTab === 'rep-panels' && !opts.keepRepPanel && isAdminRole();
    state.activeTab = tab;
    updateAgentHeader();
    $('#page-title').textContent = t(TAB_TITLE_KEYS[tab]);
    $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
    $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${tab}`));
    if (clickingSameRepPanels && state.activeRepPanelId) {
      closeRepPanel({ pushHistory: true });
    }
    if (tab === 'audit') loadAuditLogs();
    if (!opts.fromPopState && window.history?.pushState) {
      const nextHash = `#${tab}`;
      if (window.location.hash !== nextHash) {
        window.history.pushState({ tab, repId: tab === 'rep-panels' ? (state.activeRepPanelId || '') : '' }, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    }
    closeMenu();
  }

  window.addEventListener('popstate', (event) => {
    const st = event.state;
    if (st && st.tab === 'rep-panels' && st.repId) {
      switchTab('rep-panels', { fromPopState: true, keepRepPanel: true });
      openRepPanel(st.repId, st.subView || '', { fromPopState: true });
      return;
    }
    if (state.activeRepPanelId && isAdminRole()) {
      closeRepPanel({ pushHistory: false });
    }
    const hashTab = (window.location.hash || '').replace('#', '');
    if (st?.tab && TAB_TITLE_KEYS[st.tab]) {
      switchTab(st.tab, { fromPopState: true });
    } else if (hashTab && TAB_TITLE_KEYS[hashTab]) {
      switchTab(hashTab, { fromPopState: true });
    }
  });

  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  $$('[data-jump-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab)));
  const menu = $('#mobile-menu-btn');
  menu.setAttribute('aria-controls', 'sidebar');
  menu.setAttribute('aria-expanded', 'false');
  menu.addEventListener('click', () => {
    $('#sidebar').classList.add('open');
    menu.setAttribute('aria-expanded', 'true');
    $('#sidebar .nav-item.active')?.focus();
  });
  function closeMenu() {
    $('#sidebar').classList.remove('open');
    menu.setAttribute('aria-expanded', 'false');
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#sidebar').classList.contains('open')) {
      closeMenu();
      menu.focus();
    }
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('#mobile-menu-btn, #sidebar')) closeMenu();
  });
  $('#refresh-btn').addEventListener('click', refreshAll);

  // ---------- Render Helpers ----------

  function renderKpis(container, items) {
    clear(container);
    for (const item of items) {
      const card = el('div', { class: 'kpi-card' });
      card.append(el('span', {}, item.label), el('strong', {}, String(item.value)));
      if (item.sub) card.append(el('small', {}, item.sub));
      container.appendChild(card);
    }
  }

  function renderBars(container, rows, emptyKey = 'no_data') {
    clear(container);
    if (!rows || rows.length === 0) {
      container.appendChild(el('p', { class: 'muted' }, t(emptyKey)));
      return;
    }
    const max = Math.max(...rows.map((r) => Number(r.value || 0)), 1);
    for (const r of rows) {
      const row = el('div', { class: 'bar-row' });
      const meta = el('div', { class: 'bar-meta' });
      meta.append(el('span', {}, r.label), el('span', {}, r.display ?? String(r.value)));
      const track = el('div', { class: 'bar-track' });
      const fill = el('div', { class: 'bar-fill' });
      fill.style.width = `${Math.max(4, Math.round((Number(r.value || 0) / max) * 100))}%`;
      track.appendChild(fill);
      row.append(meta, track);
      container.appendChild(row);
    }
  }

  function buildLeadFiltersQuery() {
    const params = new URLSearchParams();
    const s = $('#filter-search').value.trim();
    const st = $('#filter-status').value;
    const src = $('#filter-source').value;
    const pr = $('#filter-priority').value;
    if (s) params.set('search', s);
    if (st) params.set('status', st);
    if (src) params.set('source', src);
    if (pr) params.set('priority', pr);
    return params.toString();
  }

  let leadRequest = 0;
  async function loadLeads(page = state.leadPage) {
    const request = ++leadRequest;
    const qs = new URLSearchParams(buildLeadFiltersQuery());
    qs.set('page', String(page));
    const { data } = await api('/api/crm/leads?' + qs);
    if (!data?.ok || request !== leadRequest) return;
    state.leads = data.leads;
    state.leadPage = data.page;
    state.pageSize = data.limit;
    state.leadTotal = data.total;
    renderLeadsTable();
  }

  // Filters and pagination on the contacts table must not hide opportunities
  // on the board or remove contacts from the task picker.
  let boardRequest = 0;
  async function loadBoard() {
    const request = ++boardRequest;
    const items = [];
    for (let page = 1; ; page++) {
      const { data } = await api('/api/crm/leads?view=board&page=' + page);
      if (!data?.ok || request !== boardRequest) return;
      items.push(...data.leads);
      if (page * data.limit >= data.total || !data.leads.length) break;
    }
    state.board = items;
    renderKanban();
    renderOverviewLeads();
    populateTaskLeadSelect();
  }

  $('#leads-prev').addEventListener('click', () => loadLeads(state.leadPage - 1));
  $('#leads-next').addEventListener('click', () => loadLeads(state.leadPage + 1));

  function scoreClass(score) {
    const n = Number(score || 0);
    return n >= 70 ? 'high' : n >= 45 ? 'mid' : 'low';
  }

  function makeScoreBadge(score) {
    const n = Number(score || 0);
    return el('span', { class: `score-badge ${scoreClass(n)}` }, `${n}/100`);
  }

  function formatOverdueLabel(lead) {
    const raw = lead?.created_at;
    const ms = raw ? Date.now() - new Date(raw).getTime() : NaN;
    if (!Number.isFinite(ms) || ms <= 0) return t('badge_overdue');
    const totalMin = Math.floor(ms / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    const suffix = window.SwiftI18n?.getLang?.() === 'en' ? 'overdue' : 'sin contactar';
    if (days > 0) return `${days}d ${hours}h ${suffix}`;
    if (hours > 0) return `${hours}h ${mins}m ${suffix}`;
    return `${Math.max(1, mins)}m ${suffix}`;
  }

  function renderOverviewLeads() {
    const tbody = $('#overview-leads-body');
    clear(tbody);
    for (const lead of state.board.slice(0, 6)) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));
      const leadTd = el('td');
      leadTd.append(el('span', {}, lead.name));
      if (lead.is_overdue) {
        leadTd.append(' ', el('span', { class: 'badge overdue' }, formatOverdueLabel(lead)));
      }
      tr.append(
        leadTd,
        el('td', {}, lead.company || '—'),
        el('td', {}, sourceLabel(lead.source)),
        el('td', {}, lead.interest || '—'),
        (() => {
          const td = el('td');
          td.appendChild(el('span', { class: `badge ${lead.status}` }, stageLabel(lead.status)));
          return td;
        })(),
        el('td', {}, fmtMoney(lead.deal_value)),
        el('td', {}, (lead.created_at || '').slice(0, 10))
      );
      tbody.appendChild(tr);
    }
    if (state.board.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '7', class: 'muted' }, t('no_leads_yet')));
      tbody.appendChild(tr);
    }
  }

  function renderLeadsTable() {
    const end = Math.min(state.leadPage * state.pageSize, state.leadTotal);
    $('#leads-page').textContent = t('lead_range', {
      first: state.leadTotal ? (state.leadPage - 1) * state.pageSize + 1 : 0,
      last: end,
      total: state.leadTotal,
    });
    $('#leads-prev').disabled = state.leadPage <= 1;
    $('#leads-next').disabled = end >= state.leadTotal;
    const tbody = $('#leads-table-body');
    clear(tbody);
    for (const lead of state.leads) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));

      const nameTd = el('td');
      const nameRow = el('div');
      nameRow.append(el('strong', {}, lead.name));
      if (lead.is_overdue) nameRow.append(' ', el('span', { class: 'badge overdue' }, formatOverdueLabel(lead)));
      nameTd.append(
        nameRow,
        el('div', { class: 'muted' }, [lead.email, lead.phone].filter(Boolean).join(' · ') || t('no_contact_info'))
      );

      const srcTd = el('td');
      srcTd.append(
        el('div', {}, sourceLabel(lead.source)),
        el('div', { class: 'muted' }, [lead.utm_source, lead.utm_campaign].filter(Boolean).join(' / ') || t('direct'))
      );

      const scoreTd = el('td');
      scoreTd.appendChild(makeScoreBadge(lead.lead_score));

      const priTd = el('td');
      priTd.appendChild(el('span', { class: `badge ${lead.priority}` }, priorityLabel(lead.priority)));

      const stTd = el('td');
      stTd.appendChild(el('span', { class: `badge ${lead.status}` }, stageLabel(lead.status)));

      tr.append(
        nameTd,
        makePhoneCell(lead),
        el('td', {}, lead.assigned_to || '—'),
        el('td', {}, lead.company || '—'),
        el('td', {}, lead.interest || '—'),
        srcTd,
        scoreTd,
        priTd,
        stTd,
        el('td', {}, fmtMoney(lead.deal_value)),
        el('td', {}, (lead.created_at || '').replace('T', ' ').slice(0, 16))
      );
      tbody.appendChild(tr);
    }
    if (state.leads.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '11', class: 'muted' }, t('no_leads_filter')));
      tbody.appendChild(tr);
    }
  }

  function renderKanban() {
    const stageChips = $('#kanban-stage-chips');
    const fieldChips = $('#kanban-field-chips');
    if (stageChips) {
      clear(stageChips);
      for (const st of STAGES) {
        const active = kanbanPrefs.stages.includes(st);
        const count = state.board.filter((l) => l.status === st).length;
        const chip = el(
          'button',
          { type: 'button', class: `kb-chip ${active ? 'active' : ''}`, 'aria-pressed': String(active) },
          `${active ? '✓ ' : '+ '}${stageLabel(st)}${!active && count ? ` (${count})` : ''}`
        );
        chip.addEventListener('click', () => {
          if (active && kanbanPrefs.stages.length <= 1) return;
          kanbanPrefs.stages = active
            ? kanbanPrefs.stages.filter((s) => s !== st)
            : STAGES.filter((s) => kanbanPrefs.stages.includes(s) || s === st);
          saveKanbanPrefs(kanbanPrefs);
          renderKanban();
        });
        stageChips.appendChild(chip);
      }
    }
    if (fieldChips) {
      clear(fieldChips);
      const defs = [
        ['value', 'kb_mod_value'],
        ['priority', 'kb_mod_priority'],
        ['source', 'kb_mod_source'],
      ];
      for (const [key, i18nKey] of defs) {
        const active = Boolean(kanbanPrefs.fields[key]);
        const chip = el(
          'button',
          { type: 'button', class: `kb-chip ${active ? 'active' : ''}`, 'aria-pressed': String(active) },
          `${active ? '✓ ' : '+ '}${t(i18nKey)}`
        );
        chip.addEventListener('click', () => {
          kanbanPrefs.fields[key] = !active;
          saveKanbanPrefs(kanbanPrefs);
          renderKanban();
        });
        fieldChips.appendChild(chip);
      }
    }

    const board = $('#kanban-board');
    clear(board);
    const activeStages = STAGES.filter((s) => kanbanPrefs.stages.includes(s));
    for (const stage of activeStages) {
      const items = state.board.filter((l) => l.status === stage);
      const totalVal = items.reduce((acc, l) => acc + Number(l.deal_value || 0), 0);
      const col = el('div', { class: 'kanban-col' });
      const head = el('div', { class: 'kanban-head' });
      head.append(el('strong', {}, `${stageLabel(stage)} (${items.length})`), el('span', {}, fmtMoney(totalVal)));
      const list = el('div', { class: 'kanban-items' });

      for (const lead of items) {
        const card = el('div', { class: 'kanban-card' });
        card.addEventListener('click', () => openLeadDrawer(lead.id));
        const topRow = el('div', { class: 'drawer-badges' });
        topRow.append(el('strong', {}, lead.name), makeScoreBadge(lead.lead_score));
        if (lead.is_overdue) topRow.append(el('span', { class: 'badge overdue' }, formatOverdueLabel(lead)));
        card.append(
          topRow,
          el('span', { class: 'muted' }, lead.company || lead.interest || sourceLabel(lead.source))
        );
        const metaParts = [];
        if (kanbanPrefs.fields.value) metaParts.push(fmtMoney(lead.deal_value));
        if (kanbanPrefs.fields.priority) metaParts.push(priorityLabel(lead.priority).toUpperCase());
        if (metaParts.length) card.appendChild(el('div', {}, metaParts.join(' · ')));
        if (kanbanPrefs.fields.source) {
          card.appendChild(
            el('div', { class: 'muted' }, [sourceLabel(lead.source), lead.utm_source].filter(Boolean).join(' / '))
          );
        }
        const actions = el('div', { class: 'kanban-card-actions' });
        if (stage === 'new') {
          const contactBtn = el(
            'button',
            { type: 'button', class: 'btn primary small' },
            window.SwiftI18n?.getLang?.() === 'en' ? '✓ Contacted' : '✓ Contactado'
          );
          contactBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await markLeadContacted(lead.id, contactBtn);
          });
          actions.appendChild(contactBtn);
        }
        const idx = activeStages.indexOf(stage);
        if (idx > 0) {
          const prevBtn = el('button', { type: 'button', class: 'btn ghost small' }, '←');
          prevBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const target = activeStages[idx - 1];
            if (!window.confirm(say(`¿Mover "${lead.name}" a ${stageLabel(target)}?`, `Move "${lead.name}" to ${stageLabel(target)}?`))) return;
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: target }) });
            await refreshAll();
          });
          actions.appendChild(prevBtn);
        } else {
          actions.appendChild(el('span'));
        }
        if (idx < activeStages.length - 1) {
          const nextBtn = el('button', { type: 'button', class: 'btn primary small' }, '→');
          nextBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const target = activeStages[idx + 1];
            if (!window.confirm(say(`¿Mover "${lead.name}" a ${stageLabel(target)}?`, `Move "${lead.name}" to ${stageLabel(target)}?`))) return;
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: target }) });
            await refreshAll();
          });
          actions.appendChild(nextBtn);
        }
        card.appendChild(actions);
        list.appendChild(card);
      }

      col.append(head, list);
      board.appendChild(col);
    }
  }

  async function markLeadContacted(leadId, btn) {
    if (!leadId) return;
    if (btn) btn.disabled = true;
    try {
      const { res, data } = await api(`/api/crm/leads/${encodeURIComponent(leadId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'contacted' }),
      });
      if (!res.ok || !data?.ok) {
        window.alert(data?.error || t('save_failed'));
        return;
      }
      const noteText = window.SwiftI18n?.getLang?.() === 'en' ? 'Marked as contacted.' : 'Marcado como contactado.';
      await api(`/api/crm/leads/${encodeURIComponent(leadId)}/notes`, {
        method: 'POST',
        body: JSON.stringify({ body: noteText }),
      }).catch(() => {});
      await Promise.all([loadLeads(), loadBoard(), loadAnalytics()]);
      if (state.selectedLeadId === leadId && !$('#lead-drawer')?.hidden) {
        await openLeadDrawer(leadId);
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('#drawer-mark-contacted-btn')?.addEventListener('click', () => {
    if (state.selectedLeadId) markLeadContacted(state.selectedLeadId, $('#drawer-mark-contacted-btn'));
  });

  // ---------- Lead Detail Drawer ----------

  let drawerRequest = 0;
  let draftRequest = 0;
  async function openLeadDrawer(leadId) {
    const request = ++drawerRequest;
    const { data } = await api(`/api/crm/leads/${leadId}`);
    if (request !== drawerRequest || !data?.ok || data.lead?.id !== leadId) return;
    draftRequest++;
    const lead = data.lead;
    if (state.selectedLeadId !== leadId) {
      $('#drawer-note-form').reset();
      $$('#lead-drawer output').forEach(node => { node.textContent = ''; });
    }
    state.selectedLeadId = lead.id;

    $('#drawer-source-badge').textContent = sourceLabel(lead.source);
    const scoreBadge = $('#drawer-score-badge');
    scoreBadge.textContent = `${Number(lead.lead_score || 0)}/100`;
    scoreBadge.className = `score-badge ${scoreClass(lead.lead_score)}`;
    const drawerOverdue = $('#drawer-overdue-badge');
    drawerOverdue.hidden = !lead.is_overdue;
    if (lead.is_overdue) drawerOverdue.textContent = formatOverdueLabel(lead);
    const markContactedBtn = $('#drawer-mark-contacted-btn');
    if (markContactedBtn) {
      markContactedBtn.hidden = lead.status !== 'new';
      markContactedBtn.textContent = window.SwiftI18n?.getLang?.() === 'en' ? '✓ Contacted' : '✓ Contactado';
    }
    $('#drawer-name').textContent = lead.name;
    $('#drawer-company').textContent = [lead.company, lead.city].filter(Boolean).join(' · ') || t('no_company');

    const reasonsBox = $('#drawer-score-reasons');
    clear(reasonsBox);
    for (const r of lead.score_reasons || []) {
      reasonsBox.appendChild(el('span', { class: 'score-reason-pill' }, t(`sr_${r}`)));
    }

    const repCard = $('#drawer-rep-card');
    clear(repCard);
    if (lead.assigned_rep || lead.assigned_to) {
      const repName = lead.assigned_rep?.name || lead.assigned_to;
      const repShift = lead.assigned_rep?.shift ? t(`shift_${lead.assigned_rep.shift}`) : '';
      const repPhone = lead.assigned_rep?.phone || '';
      repCard.append(
        el('strong', {}, `${repName}${repShift ? ` · ${repShift}` : ''}`),
        el('span', { class: 'muted' }, repPhone ? `${t('rep_line_label')}: ${repPhone}` : '')
      );
    } else {
      repCard.appendChild(el('span', { class: 'muted' }, t('no_rep_assigned')));
    }

    const callRow = $('#drawer-call-row');
    clear(callRow);
    if (lead.phone) {
      const callBtn = el('a', { class: 'call-link', href: telHref(lead.phone) }, `☎ ${t('btn_call_now', { phone: lead.phone })}`);
      callBtn.addEventListener('click', () => {
        void logCallClick(lead.id);
      });
      callRow.appendChild(callBtn);
    } else {
      callRow.appendChild(el('span', { class: 'muted' }, t('no_phone_listed')));
    }
    const totalClicks = Number(lead.call_clicks || 0);
    callRow.appendChild(
      el(
        'span',
        { class: `call-count${totalClicks > 0 ? ' called' : ''}` },
        totalClicks > 0 ? t('call_clicks_count', { n: totalClicks }) : t('call_clicks_zero')
      )
    );

    const callLog = $('#drawer-call-log');
    clear(callLog);
    for (const c of lead.call_click_log || []) {
      const item = el('div', { class: 'note-item' });
      item.append(
        el('small', {}, fmtCaTime(c.clicked_at)),
        el('div', {}, `${c.rep_name || c.clicked_by || '—'}${c.rep_phone ? ` (${c.rep_phone})` : ''} → ${c.lead_phone || '—'}`)
      );
      callLog.appendChild(item);
    }
    if (!lead.call_click_log?.length) {
      callLog.appendChild(el('p', { class: 'muted' }, t('no_call_clicks')));
    }
    $('#drawer-draft-box').hidden = true;
    $('#draft-copy-btn').hidden = true;
    $('#drawer-draft-subject').hidden = true;
    $('#drawer-draft-body').value = '';
    $('#drawer-draft-note').textContent = '';

    const form = $('#drawer-edit-form');
    form.elements.status.value = lead.status;
    form.elements.priority.value = lead.priority;
    form.elements.deal_value.value = lead.deal_value || 0;
    if (form.elements.name) form.elements.name.value = lead.name || '';
    if (form.elements.email) form.elements.email.value = lead.email || '';
    if (form.elements.phone) form.elements.phone.value = lead.phone || '';
    if (form.elements.company) form.elements.company.value = lead.company || '';
    if (form.elements.city) form.elements.city.value = lead.city || '';
    if (form.elements.interest) form.elements.interest.value = lead.interest || '';
    const owner = form.elements.assigned_to;
    clear(owner);
    owner.appendChild(el('option', { value: '' }, t('no_rep_assigned')));
    for (const rep of state.reps.filter(r => r.active)) {
      owner.appendChild(el('option', { value: rep.name, 'data-owner-id': rep.id }, rep.name));
    }
    if (lead.assigned_to && !Array.from(owner.options).some(o => o.value === lead.assigned_to)) {
      owner.appendChild(el('option', { value: lead.assigned_to }, lead.assigned_to));
    }
    owner.value = lead.assigned_to || '';
    owner.dataset.initial = owner.value;

    const meta = $('#drawer-meta');
    clear(meta);
    const metaPairs = [
      [t('label_email'), lead.email || '—'],
      [t('label_phone'), lead.phone || '—'],
      [t('th_interest'), lead.interest || '—'],
      ['Website', lead.website || '—'],
      [t('th_received'), lead.submission_date_time || lead.created_at],
      ['First Contact', lead.first_contacted_at || t('not_yet')],
    ];
    for (const [k, v] of metaPairs) {
      meta.append(el('dt', {}, k), el('dd', {}, v));
    }

    $('#drawer-message').textContent = lead.message || t('no_message');
    $('#drawer-ai-summary').textContent = lead.ai_summary
      ? `${t('ai_summary_prefix')}\n${lead.ai_summary}`
      : t('no_ai_summary');

    const attr = $('#drawer-attribution');
    clear(attr);
    const attrPairs = [
      ['Page URL', lead.page_url || '—'],
      ['Page Title', lead.page_title || '—'],
      ['UTM Source', lead.utm_source || '—'],
      ['UTM Medium', lead.utm_medium || '—'],
      ['UTM Campaign', lead.utm_campaign || '—'],
      ['UTM Content / Term', [lead.utm_content, lead.utm_term].filter(Boolean).join(' / ') || '—'],
      ['Client IP', lead.client_ip || '—'],
      ['User Agent', lead.user_agent || '—'],
    ];
    for (const [k, v] of attrPairs) {
      attr.append(el('dt', {}, k), el('dd', {}, v));
    }

    const notesList = $('#drawer-notes-list');
    clear(notesList);
    for (const n of lead.notes || []) {
      const item = el('div', { class: 'note-item' });
      item.append(el('small', {}, `${n.author} · ${n.created_at.replace('T', ' ').slice(0, 16)}`), el('div', {}, n.body));
      notesList.appendChild(item);
    }
    if (!lead.notes || lead.notes.length === 0) {
      notesList.appendChild(el('p', { class: 'muted' }, t('no_notes')));
    }

    $('#lead-drawer').hidden = false;
  }

  $('#drawer-close').addEventListener('click', () => {
    drawerRequest++;
    draftRequest++;
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
  });

  bindSave('#drawer-edit-form', fd => {
    if (!state.selectedLeadId) return;
    const owner = $('#drawer-edit-form').elements.assigned_to;
    const payload = Object.fromEntries(fd);
    if (payload.deal_value === '' || payload.deal_value == null) payload.deal_value = '0';
    for (const k of ['name', 'email', 'phone', 'company', 'city', 'interest']) {
      if (typeof payload[k] === 'string') payload[k] = payload[k].trim();
    }
    if (owner.dataset.initial === owner.value) delete payload.assigned_to;
    else payload.owner_id = owner.selectedOptions[0]?.dataset.ownerId;
    return api(`/api/crm/leads/${state.selectedLeadId}`, { method: 'PATCH', body: JSON.stringify(payload) });
  }, async ({ lead }) => {
    await refreshAll();
    if (state.selectedLeadId === lead.id) await openLeadDrawer(lead.id);
  }, () => say('¿Confirmas guardar los cambios de este lead?', 'Confirm saving changes to this lead?'));

  bindSave('#drawer-note-form', fd => {
    const body = String(fd.get('body') || '').trim();
    if (!body || !state.selectedLeadId) return;
    return api(`/api/crm/leads/${state.selectedLeadId}/notes`, {
      method: 'POST', body: JSON.stringify({ body }),
    });
  }, ({ note }) => state.selectedLeadId === note.lead_id && openLeadDrawer(note.lead_id),
    () => say('¿Confirmas agregar esta nota interna?', 'Confirm adding this internal note?'));

  $('#drawer-delete-btn').addEventListener('click', async () => {
    if (!state.selectedLeadId) return;
    const name = $('#drawer-name')?.textContent || 'this lead';
    if (!window.confirm(say(`¿Seguro que quieres ELIMINAR a "${name}"? Esta acción no se puede deshacer.`, `Are you sure you want to DELETE "${name}"? This cannot be undone.`))) return;
    const id = state.selectedLeadId;
    const { res, data } = await api(`/api/crm/leads/${id}`, { method: 'DELETE' });
    if (!res.ok || !data?.ok) return;
    if (state.selectedLeadId !== id) return refreshAll();
    drawerRequest++;
    draftRequest++;
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
    await refreshAll();
  });

  async function generateDraft(channel) {
    if (!state.selectedLeadId) return;
    const request = ++draftRequest;
    const leadId = state.selectedLeadId;
    const box = $('#drawer-draft-box');
    const subjEl = $('#drawer-draft-subject');
    const bodyEl = $('#drawer-draft-body');
    const noteEl = $('#drawer-draft-note');
    const copyBtn = $('#draft-copy-btn');
    box.hidden = false;
    copyBtn.hidden = true;
    subjEl.hidden = true;
    bodyEl.value = t('draft_generating');
    noteEl.textContent = '';
    const lang = window.SwiftI18n?.getLang() === 'es' ? 'es' : 'en';
    const { res, data } = await api(`/api/crm/leads/${leadId}/draft`, {
      method: 'POST',
      body: JSON.stringify({ channel, lang }),
    }).catch(() => ({}));
    if (request !== draftRequest || state.selectedLeadId !== leadId) return;
    if (!res?.ok || !data?.ok) {
      bodyEl.value = data?.error || t('save_failed');
      return;
    }
    if (data.subject) {
      subjEl.textContent = `${t('draft_subject_prefix')} ${data.subject}`;
      subjEl.hidden = false;
    }
    bodyEl.value = data.body || '';
    noteEl.textContent = data.mode === 'ai' ? t('draft_mode_ai') : t('draft_mode_local');
    copyBtn.hidden = false;
  }

  $('#draft-email-btn')?.addEventListener('click', () => generateDraft('email'));
  $('#draft-sms-btn')?.addEventListener('click', () => generateDraft('sms'));
  $('#draft-copy-btn')?.addEventListener('click', async () => {
    const btn = $('#draft-copy-btn');
    const subj = $('#drawer-draft-subject').hidden ? '' : `${$('#drawer-draft-subject').textContent}\n\n`;
    await navigator.clipboard.writeText(`${subj}${$('#drawer-draft-body').value}`).catch(() => {});
    const prev = btn.textContent;
    btn.textContent = t('btn_copied');
    setTimeout(() => (btn.textContent = prev), 1400);
  });

  $('#overdue-filter-btn')?.addEventListener('click', async () => {
    $('#filter-status').value = 'new';
    $('#filter-priority').value = '';
    $('#filter-source').value = '';
    $('#filter-search').value = '';
    switchTab('leads');
    await loadLeads(1);
  });

  // ---------- Filters, Export & New Lead ----------

  ['#filter-search', '#filter-status', '#filter-source', '#filter-priority'].forEach((sel) => {
    $(sel).addEventListener(sel === '#filter-search' ? 'input' : 'change', () => loadLeads(1));
  });

  $('#export-csv-btn').addEventListener('click', () => {
    const qs = buildLeadFiltersQuery();
    window.location.href = `/api/crm/leads/export?format=csv${qs ? `&${qs}` : ''}`;
  });
  $('#export-json-btn').addEventListener('click', () => {
    const qs = buildLeadFiltersQuery();
    window.location.href = `/api/crm/leads/export?format=json${qs ? `&${qs}` : ''}`;
  });

  $('#new-lead-btn').addEventListener('click', () => $('#new-lead-modal').showModal());
  $('#new-lead-close').addEventListener('click', () => $('#new-lead-modal').close());
  bindSave('#new-lead-form', fd => {
    const payload = Object.fromEntries(fd);
    payload.deal_value = Number(payload.deal_value || 0);
    return api('/api/crm/leads', { method: 'POST', body: JSON.stringify(payload) });
  }, async () => {
    $('#new-lead-modal').close();
    state.leadPage = 1;
    for (const input of $$('#tab-leads .toolbar input, #tab-leads .toolbar select')) input.value = '';
    await refreshAll();
  }, (fd) => say(`¿Confirmas crear el lead "${fd.get('name') || ''}"?`, `Confirm creating lead "${fd.get('name') || ''}"?`));

  // ---------- Analytics (CRM + Web) ----------

  async function loadAnalytics() {
    if (!isAdminRole()) return;
    const [crmRes, webRes] = await Promise.all([
      api('/api/crm/analytics/crm?days=30'),
      api('/api/crm/analytics/web?days=30'),
    ]);
    const crm = crmRes.data?.analytics;
    const web = webRes.data?.analytics;
    if (!crm || !web) return;

    $('#seed-banner').hidden = crm.total_leads > 0 || web.total_events > 0;
    const overdueCount = Number(crm.overdue_count || 0);
    $('#overdue-banner').hidden = overdueCount === 0;
    if (overdueCount > 0) {
      $('#overdue-banner-title').textContent = t('overdue_banner_title', { n: overdueCount });
    }

    renderKpis($('#overview-kpis'), [
      {
        label: t('kpi_total_leads'),
        value: crm.total_leads,
        sub: overdueCount > 0 ? t('kpi_overdue_sub', { n: overdueCount }) : t('kpi_new_sub', { n: crm.new_leads }),
      },
      { label: t('kpi_avg_score'), value: `${crm.avg_score || 0}/100`, sub: t('kpi_qual_sub', { n: crm.qualification_rate }) },
      { label: t('kpi_qual_won'), value: crm.qualified_leads, sub: t('kpi_won_sub', { n: crm.won_leads }) },
      { label: t('kpi_active_pipe'), value: fmtMoney(crm.pipeline_value), sub: t('kpi_won_val_sub', { v: fmtMoney(crm.won_value) }) },
      { label: t('kpi_site_visits'), value: web.pageviews, sub: t('kpi_unique_sub', { n: web.unique_visitors }) },
      { label: t('kpi_avg_dwell'), value: fmtDwell(web.avg_dwell_seconds), sub: t('kpi_avg_scroll_sub', { n: web.avg_scroll_depth }) },
    ]);

    renderBars(
      $('#overview-funnel'),
      STAGES.map((st) => ({
        label: stageLabel(st),
        value: crm.funnel?.[st]?.count || 0,
        display: `${crm.funnel?.[st]?.count || 0} (${fmtMoney(crm.funnel?.[st]?.value || 0)})`,
      }))
    );

    renderBars(
      $('#overview-origins'),
      (web.by_origin || []).map((o) => ({
        label: o.origin,
        value: o.visits,
        display: `${o.visits} · ${fmtDwell(o.avg_dwell)}`,
      })),
      'no_visits_yet'
    );

    renderKpis($('#crm-analytics-kpis'), [
      { label: t('kpi_total_leads'), value: crm.total_leads },
      { label: t('kpi_qual_rate'), value: `${crm.qualification_rate}%` },
      { label: t('kpi_close_rate'), value: `${crm.conversion_rate}%` },
      { label: t('kpi_open_pipe'), value: fmtMoney(crm.pipeline_value) },
      { label: t('kpi_won_rev'), value: fmtMoney(crm.won_value) },
      { label: t('kpi_open_tasks'), value: crm.open_tasks },
    ]);

    renderBars($('#crm-by-source'), (crm.by_source || []).map((s) => ({ label: sourceLabel(s.source), value: s.count })));
    renderBars($('#crm-by-interest'), (crm.by_interest || []).map((i) => ({ label: i.interest, value: i.count })));

    const trendBox = $('#crm-daily-trend');
    clear(trendBox);
    const maxDay = Math.max(...(crm.daily_trend || []).map((d) => d.count), 1);
    for (const d of crm.daily_trend || []) {
      const col = el('div', { class: 'trend-col' });
      const bar = el('div', { class: 'trend-bar', title: `${d.day}: ${d.count}` });
      bar.style.height = `${Math.max(8, Math.round((d.count / maxDay) * 100))}%`;
      col.append(bar, el('span', {}, d.day.slice(5)));
      trendBox.appendChild(col);
    }
    if (!crm.daily_trend?.length) trendBox.appendChild(el('p', { class: 'muted' }, t('no_lead_activity')));

    const campBody = $('#crm-campaigns-body');
    clear(campBody);
    for (const c of crm.by_campaign || []) {
      const tr = el('tr');
      tr.append(el('td', {}, c.utm_source), el('td', {}, c.utm_campaign), el('td', {}, String(c.count)));
      campBody.appendChild(tr);
    }

    renderKpis($('#web-analytics-kpis'), [
      { label: t('kpi_pageviews'), value: web.pageviews },
      { label: t('kpi_unique_visitors'), value: web.unique_visitors },
      { label: t('kpi_sessions'), value: web.sessions },
      { label: t('kpi_avg_dwell'), value: fmtDwell(web.avg_dwell_seconds) },
      { label: t('kpi_avg_scroll'), value: `${web.avg_scroll_depth}%` },
      { label: t('kpi_total_events'), value: web.total_events },
    ]);

    renderBars(
      $('#web-by-origin'),
      (web.by_origin || []).map((o) => ({
        label: o.origin,
        value: o.visits,
        display: `${o.visits} · ${fmtDwell(o.avg_dwell)}`,
      })),
      'waiting_traffic'
    );
    renderBars($('#web-by-device'), (web.by_device || []).map((d) => ({ label: d.device, value: d.count })), 'no_devices');
    renderBars($('#web-by-location'), (web.by_location || []).map((l) => ({ label: l.location, value: l.count })), 'no_locations');
    renderBars(
      $('#web-top-pages'),
      (web.top_pages || []).map((p) => ({ label: p.path, value: p.visits, display: `${p.visits} · ${fmtDwell(p.avg_dwell)}` })),
      'no_pages'
    );
    renderBars(
      $('#web-cta-events'),
      (web.cta_events || []).map((e) => ({ label: `${e.event} (${e.label})`, value: e.count })),
      'no_ctas'
    );

    const recentBody = $('#web-recent-body');
    clear(recentBody);
    for (const v of web.recent_visits || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, v.page_path),
        el('td', {}, v.cta_label ? `${v.event_name}: ${v.cta_label}` : v.event_name),
        el('td', {}, [v.utm_source || v.referrer_domain, v.utm_campaign].filter(Boolean).join(' / ')),
        el('td', {}, fmtDwell(v.dwell_seconds)),
        el('td', {}, `${v.scroll_depth}%`),
        el('td', {}, `${v.device_type} · ${v.browser}/${v.os}`),
        el('td', {}, [v.city, v.country].filter(Boolean).join(', ') || '—'),
        el('td', {}, (v.created_at || '').replace('T', ' ').slice(0, 16))
      );
      recentBody.appendChild(tr);
    }
    if (!web.recent_visits?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '8', class: 'muted' }, t('no_visits_yet')));
      recentBody.appendChild(tr);
    }
  }

  // ---------- Webhooks ----------

  async function loadWebhooks() {
    if (!isAdminRole()) return;
    const { data } = await api('/api/crm/webhooks/config');
    if (!data?.ok) return;
    $('#wh-leads-url').value = data.leads_webhook_url || '';
    $('#wh-leads-secret').value = data.leads_webhook_secret || '';
    $('#wh-analytics-url').value = data.analytics_webhook_url || '';
    $('#wh-analytics-secret').value = data.analytics_webhook_secret || '';
    $('#wh-cf-snippet').value = data.cloudflare_env_snippet || '';

    const tbody = $('#webhook-events-body');
    clear(tbody);
    for (const ev of data.events || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, ev.event_id),
        el('td', {}, ev.endpoint_type),
        el('td', {}, ev.summary || '—'),
        el('td', {}, ev.source_ip || '—'),
        el('td', {}, (ev.received_at || '').replace('T', ' ').slice(0, 19))
      );
      tbody.appendChild(tr);
    }
    if (!data.events?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '5', class: 'muted' }, t('no_wh_events')));
      tbody.appendChild(tr);
    }
  }

  $$('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      await navigator.clipboard.writeText(target.value).catch(() => {});
      const prev = btn.textContent;
      btn.textContent = t('btn_copied');
      setTimeout(() => (btn.textContent = prev), 1400);
    });
  });

  $('#rotate-leads-secret').addEventListener('click', async () => {
    if (!window.confirm(say('¿Rotar el secreto del webhook de Leads? Las integraciones que usen la clave anterior dejarán de funcionar.', 'Rotate the Leads webhook secret? Integrations using the old key will stop working.'))) return;
    await api('/api/crm/webhooks/rotate', { method: 'POST', body: JSON.stringify({ kind: 'leads' }) });
    await loadWebhooks();
  });
  $('#rotate-analytics-secret').addEventListener('click', async () => {
    if (!window.confirm(say('¿Rotar el secreto del webhook de Analytics? Las integraciones que usen la clave anterior dejarán de funcionar.', 'Rotate the Analytics webhook secret? Integrations using the old key will stop working.'))) return;
    await api('/api/crm/webhooks/rotate', { method: 'POST', body: JSON.stringify({ kind: 'analytics' }) });
    await loadWebhooks();
  });
  $('#test-webhook-btn').addEventListener('click', async () => {
    $('#webhook-test-status').textContent = t('wh_testing');
    const { res, data } = await api('/api/crm/webhooks/test', { method: 'POST' });
    $('#webhook-test-status').textContent = res.ok
      ? t('wh_delivered', { id: data.event_id })
      : data?.error || t('wh_failed');
    await refreshAll();
  });

  // ---------- Tasks ----------

  function populateTaskLeadSelect() {
    const sel = $('#task-lead-select');
    const prev = sel.value;
    clear(sel);
    sel.appendChild(el('option', { value: '' }, t('opt_no_lead')));
    const frequency = new Map();
    for (const l of state.board) frequency.set(l.name, (frequency.get(l.name) || 0) + 1);
    for (const l of state.board) {
      const detail = frequency.get(l.name) > 1 ? [l.company, l.email || l.phone, l.id].filter(Boolean).join(' · ') : l.company || sourceLabel(l.source);
      sel.appendChild(el('option', { value: l.id }, `${l.name} (${detail})`));
    }
    sel.value = prev;
    if (prev && sel.selectedIndex === -1) {
      sel.appendChild(el('option', { value: prev }, say('Contacto no disponible', 'Contact unavailable')));
      sel.value = prev;
    }
  }

  async function loadTasks() {
    const { data } = await api('/api/crm/tasks');
    if (!data?.ok) return;
    const box = $('#tasks-list');
    clear(box);
    for (const task of data.tasks || []) {
      const row = el('div', { class: `task-row ${task.status === 'done' ? 'done' : ''}` });
      const left = el('div', { class: 'task-left' });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = task.status === 'done';
      cb.addEventListener('change', async () => {
        const nextStatus = cb.checked ? 'done' : 'open';
        if (!window.confirm(say(`¿Confirmas marcar "${task.title}" como ${nextStatus === 'done' ? 'completada' : 'pendiente'}?`, `Mark "${task.title}" as ${nextStatus}?`))) {
          cb.checked = task.status === 'done';
          return;
        }
        cb.disabled = true;
        const result = await api(`/api/crm/tasks/${task.id}`, {
          method: 'PATCH', body: JSON.stringify({ status: nextStatus }),
        }).catch(() => null);
        if (!result?.data?.ok) {
          cb.checked = task.status === 'done';
          cb.disabled = false;
          if (!row.querySelector('output')) row.appendChild(el('output', { class: 'form-error' }, t('save_failed')));
          return;
        }
        await refreshAll();
      });
      const text = el('div');
      text.append(
        el('strong', {}, task.title),
        el('div', { class: 'muted' }, [task.lead_name, task.due_date ? `${t('due_prefix')} ${task.due_date}` : ''].filter(Boolean).join(' · ') || t('general_task'))
      );
      left.append(cb, text);
      row.append(left, el('span', { class: 'badge' }, task.status));
      box.appendChild(row);
    }
    if (!data.tasks?.length) box.appendChild(el('p', { class: 'muted' }, t('no_tasks')));
  }

  bindSave('#task-create-form', fd => api('/api/crm/tasks', {
    method: 'POST', body: JSON.stringify(Object.fromEntries(fd)),
  }), refreshAll, (fd) => say(`¿Confirmas crear la tarea "${fd.get('title') || ''}"?`, `Confirm creating task "${fd.get('title') || ''}"?`));

  $('#seed-demo-btn').addEventListener('click', async () => {
    await api('/api/crm/demo/seed', { method: 'POST' });
    await refreshAll();
  });

  // ---------- Internal CRM Copilot & Hybrid Voice ----------

  const agentPanel = $('#copilot-panel');
  const agentInput = $('#copilot-input');
  const chatShortcut = $('#open-copilot-top');
  const resetDialog = $('#agent-reset');
  let responseMode = 'auto';

  function detectResponseMode(question) {
    const q = String(question || '').toLowerCase();
    if (/\b(fuente|source|auditar|audit|verificar|verify|timestamp|hora exacta|de d[oó]nde|where does|exact time|last updated|cu[aá]ndo se actualiz)\b/.test(q)) {
      return 'scholar';
    }
    if (/\b(desglose|breakdown|detallado|detailed|reporte|report|resumen|summary|comparar|compare|por etapa|by stage|por vendedor|by rep|m[eé]tricas|metrics|anal[ií]ticas|analytics|c[oó]mo vamos|how are we doing)\b/.test(q)) {
      return 'deep';
    }
    return 'swift';
  }
  let popoverTrigger = null;

  function updateAgentHeader() {
    const key = state.activeTab === 'agent' ? 'agent_new' : 'btn_open_copilot';
    chatShortcut.disabled = state.activeTab === 'agent' && state.chatBusy;
    chatShortcut.querySelector('span').dataset.i18n = key;
    chatShortcut.querySelector('span').textContent = t(key);
    chatShortcut.setAttribute('aria-label', t(key));
    chatShortcut.title = t(key);
    $$('.nav-item').forEach(btn => {
      if (btn.dataset.tab === state.activeTab) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
  }

  function resetConversation() {
    chatTurn++;
    stopDictation();
    state.chatFlow = state.chatContext = null;
    state.copilotHistory = [];
    closeAgentPopover();
    messageList.replaceChildren();
    agentPanel.classList.remove('is-thread');
    agentInput.value = '';
    window.speechSynthesis?.cancel();
    renderChatControls();
  }

  chatShortcut.addEventListener('click', () => {
    if (state.activeTab !== 'agent') switchTab('agent');
    else if (messageList.childElementCount || agentInput.value.trim()) {
      resetDialog.returnValue = '';
      resetDialog.showModal();
      return;
    }
    agentInput.focus();
  });
  resetDialog.addEventListener('close', () => {
    if (resetDialog.returnValue === 'reset') resetConversation();
    agentInput.focus();
  });

  function fitComposer() {
    if (!agentInput.clientWidth) return;
    agentInput.style.height = 'auto';
    agentInput.style.height = agentInput.scrollHeight + 'px';
  }
  agentInput.addEventListener('input', fitComposer);
  agentInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      $('#copilot-form').requestSubmit();
    }
  });
  new ResizeObserver(fitComposer).observe(agentPanel);

  function placeAgentPopover() {
    if (!popoverTrigger) return;
    const pop = document.getElementById(popoverTrigger.getAttribute('aria-controls'));
    const rect = popoverTrigger.getBoundingClientRect();
    const pad = 8;
    const view = window.visualViewport;
    const top = (view?.offsetTop || 0) + pad;
    const bottom = top + (view?.height || window.innerHeight) - pad * 2;
    const above = rect.top - pad - top;
    const below = bottom - rect.bottom - pad;
    const opensUp = above >= below;
    const available = Math.max(above, below);
    // On a short screen, let the popup cover the bar instead of clipping menu items.
    const overlay = available < 155;
    pop.style.maxHeight = (overlay ? bottom - top : available) + 'px';
    pop.style.left = Math.max(pad, Math.min(rect.left, window.innerWidth - pop.offsetWidth - pad)) + 'px';
    pop.style.top = (overlay ? top : opensUp ? rect.top - pad - pop.offsetHeight : rect.bottom + pad) + 'px';
  }
  function closeAgentPopover(restoreFocus = false) {
    if (!popoverTrigger) return;
    const trigger = popoverTrigger;
    popoverTrigger = null;
    trigger.setAttribute('aria-expanded', 'false');
    document.getElementById(trigger.getAttribute('aria-controls')).hidden = true;
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  for (const trigger of $$('#copilot-form [aria-controls]')) {
    const pop = document.getElementById(trigger.getAttribute('aria-controls'));
    trigger.addEventListener('click', () => {
      const toggleOff = trigger === popoverTrigger;
      closeAgentPopover();
      if (toggleOff) return;
      popoverTrigger = trigger;
      trigger.setAttribute('aria-expanded', 'true');
      pop.hidden = false;
      placeAgentPopover();
      (pop.querySelector('[aria-pressed="true"]') || pop.querySelector('button')).focus({ preventScroll: true });
    });
    pop.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAgentPopover(true);
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        const buttons = Array.from(pop.querySelectorAll('button'));
        const i = buttons.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
          (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus();
      } else if (e.key === 'Tab') closeAgentPopover(true);
    });
  }
  for (const name of ['pointerdown', 'focusin']) {
    document.addEventListener(name, e => {
      if (popoverTrigger && !popoverTrigger.contains(e.target) && !e.target.closest('.agent-popover')) closeAgentPopover();
    });
  }
  window.addEventListener('resize', placeAgentPopover);
  // Some mobile keyboards reduce only the visual viewport.
  function syncAgentViewport() {
    const viewport = window.visualViewport;
    const shell = $('#app-view');
    if (viewport && viewport.scale === 1 && viewport.height < window.innerHeight - 75) {
      shell.style.setProperty('--agent-height', Math.floor(viewport.height) + 'px');
      shell.classList.add('agent-keyboard');
    } else {
      shell.style.removeProperty('--agent-height');
      shell.classList.remove('agent-keyboard');
    }
    placeAgentPopover();
  }
  window.visualViewport?.addEventListener('resize', syncAgentViewport);
  syncAgentViewport();

  function selectResponseMode(mode) {
    responseMode = mode;
    const button = $('#agent-mode');
    for (const opt of $$('#agent-modes button')) {
      const chosen = opt.dataset.mode === mode;
      opt.setAttribute('aria-pressed', String(chosen));
      if (!chosen) continue;
      const name = opt.querySelector('span').firstChild.textContent;
      button.querySelector('span').textContent = name;
      button.querySelector('use').setAttribute('href', opt.querySelector('use').getAttribute('href'));
      button.title = t('agent_modes') + ' · ' + name;
      button.setAttribute('aria-label', button.title);
    }
  }
  $('#agent-modes').addEventListener('click', e => {
    const opt = e.target.closest('button');
    if (!opt) return;
    selectResponseMode(opt.dataset.mode);
    closeAgentPopover(true);
    agentInput.focus();
  });
  $('#agent-actions').addEventListener('click', e => {
    const action = e.target.closest('button');
    if (!action) return;
    closeAgentPopover(true);
    askCopilot(t('flow_' + action.dataset.start));
  });
  $('#copilot-autospeak').addEventListener('change', e => {
    if (!e.target.checked) window.speechSynthesis?.cancel();
  });

  function agentIcon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'crm-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#ci-' + name);
    svg.appendChild(use);
    return svg;
  }

  async function speakText(text, localOnly = false) {
    if (!text) return;
    if (!localOnly && state.voiceMode === 'hybrid_openai') {
      try {
        const res = await fetch('/api/crm/copilot/speak', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
          body: JSON.stringify({ text }),
        });
        if (res.ok && (res.headers.get('content-type') || '').includes('audio/')) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audio.onended = () => URL.revokeObjectURL(url);
          await audio.play();
          return;
        }
      } catch {
        // fallback to browser speechSynthesis
      }
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      const isEs = window.SwiftI18n?.getLang() === 'es' || /[áéíóúñ¿¡]/i.test(text);
      utter.lang = isEs ? 'es-MX' : 'en-US';
      window.speechSynthesis.speak(utter);
    }
  }

  function appendCopilotMsg(role, text, suggestedTab = '', withSource = false, learnedMemories = []) {
    agentPanel.classList.add('is-thread');
    const box = $('#copilot-messages');
    const div = el('div', { class: `c-msg ${role}` });
    div.appendChild(el('div', {}, text));
    if (role === 'assistant') {
      div.appendChild($('.agent-emblem .agent-avatar').cloneNode(true));
      if (Array.isArray(learnedMemories) && learnedMemories.length) {
        const memWrap = el('div', { class: 'c-msg-memories' });
        for (const m of learnedMemories) {
          const fact = typeof m === 'string' ? m : String(m?.fact || '');
          if (!fact) continue;
          memWrap.appendChild(
            el('span', { class: 'c-mem-badge' }, `🧠 ${t('rp_learned_prefix')}: ${fact.slice(0, 80)}`)
          );
        }
        if (memWrap.childElementCount) div.appendChild(memWrap);
      }
      if (withSource && TAB_TITLE_KEYS[suggestedTab]) {
        const time = new Date().toLocaleTimeString(spanish() ? 'es-US' : 'en-US', {
          timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit',
        }) + ' PT';
        const source = el('div', { class: 'c-msg-source' });
        source.append(agentIcon('book'), [t('agent_source'), t(TAB_TITLE_KEYS[suggestedTab]), time].join(' · '));
        div.appendChild(source);
      }
      const tools = el('div', { class: 'c-msg-tools' });
      const speakBtn = el('button', { type: 'button' });
      speakBtn.append(agentIcon('sound'), t('btn_listen'));
      speakBtn.addEventListener('click', () => speakText(text, true));
      tools.appendChild(speakBtn);
      if (navigator.clipboard?.writeText) {
        const copy = el('button', { type: 'button' });
        copy.append(agentIcon('copy'), t('agent_copy'));
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(text);
            copy.replaceChildren(agentIcon('check'), t('agent_copied'));
          } catch {
            copy.textContent = say('No se pudo copiar', 'Unable to copy');
          }
          setTimeout(() => copy.replaceChildren(agentIcon('copy'), t('agent_copy')), 1800);
        });
        tools.appendChild(copy);
      }
      if (suggestedTab && TAB_TITLE_KEYS[suggestedTab]) {
        const navBtn = el(
          'button',
          { type: 'button', class: 'agent-jump' },
          t('btn_open_tab', { tab: t(TAB_TITLE_KEYS[suggestedTab]) })
        );
        navBtn.addEventListener('click', () => switchTab(suggestedTab));
        tools.appendChild(navBtn);
      }
      div.appendChild(tools);
    }
    box.appendChild(div);
    // Show the start of longer replies instead of dropping the reader at the toolbar.
    positionLatest();
  }

  const messageList = $('#copilot-messages');
  let followLatest = true;
  function positionLatest() {
    const last = messageList.lastElementChild;
    if (!last || !messageList.clientHeight) return;
    const delta = last.getBoundingClientRect().top - messageList.getBoundingClientRect().top;
    messageList.scrollTop = Math.max(0, messageList.scrollTop + delta - 10);
    followLatest = true;
  }

  messageList.addEventListener('scroll', () => {
    const last = messageList.lastElementChild;
    if (last && messageList.clientHeight) {
      followLatest = last.getBoundingClientRect().top - messageList.getBoundingClientRect().top <= messageList.clientHeight;
    }
  });
  new ResizeObserver(() => {
    if (followLatest) positionLatest();
  }).observe(messageList);

  const fold = text => text.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ');
  const spanish = () => window.SwiftI18n?.getLang() === 'es';
  const say = (es, en) => spanish() ? es : en;
  const chatReply = (text, tab) => appendCopilotMsg('assistant', text, tab);
  const flowSteps = {
    create_rep: [['name', 'rep_name'], ['phone', 'rep_phone', true], ['shift', 'rep_shift'], ['email', 'rep_email']],
    create_lead: [['name', 'lead_name'], ['phone', 'lead_phone', true], ['email', 'lead_email', true],
      ['company', 'lead_company', true], ['interest', 'lead_interest', true], ['deal_value', 'lead_value', true]],
    update_lead: [['lead', 'which_lead'], ['field', 'lead_field'], ['value', 'lead_val']],
    update_rep: [['rep', 'which_rep'], ['field', 'rep_field'], ['value', 'rep_val']],
    create_task: [['title', 'task_title'], ['lead', 'task_lead', true], ['due_date', 'task_due', true]],
    add_note: [['lead', 'note_lead'], ['body', 'note_body']],
  };
  const flowTabs = { create_rep: 'team', update_rep: 'team', create_lead: 'leads', update_lead: 'leads', create_task: 'tasks', add_note: 'leads' };
  const fieldNames = {
    phone: ['teléfono', 'phone'], email: ['correo', 'email'], shift: ['turno', 'shift'], active: ['activo', 'active'],
    name: ['nombre', 'name'], status: ['estado', 'status'], priority: ['prioridad', 'priority'],
    deal_value: ['valor', 'value'], assigned_to: ['vendedor', 'owner', 'asignado'], company: ['empresa', 'company'],
    interest: ['interés', 'interest'], title: ['título', 'title'], due_date: ['vencimiento', 'due date'], body: ['nota', 'note'],
  };
  const fieldLabel = key => fieldNames[key]?.[spanish() ? 0 : 1] || key;
  const optionSets = {
    shift: { morning: ['manana', 'am', 'm'], afternoon: ['tarde', 'pm', 't'] },
    status: { new: ['nuevo', 'nueva'], contacted: ['contactado', 'contactada'], qualified: ['calificado', 'calificada'],
      proposal: ['propuesta'], won: ['ganado', 'ganada'], lost: ['perdido', 'perdida'] },
    priority: { hot: ['caliente'], warm: ['tibio', 'tibia'], cold: ['frio', 'fria'] },
    active: { true: ['si', 'yes', '1', 'activo', 'active'], false: ['no', '0', 'inactivo', 'inactive'] },
  };

  function detectChatFlowIntent(q) {
    const match = q.match(/^(?:quiero |necesito |i want to )?(agregar|nuevo|nueva|crear|sumar|add|create|new|modificar|editar|cambiar|actualizar|edit|update|modify) (?:un |una |a |al |el |la |the |new )?(vendedor|seller|rep|sales ?rep|asesor|agent|lead|contacto|contact|cliente|tarea|task|recordatorio|reminder|nota|note)$/);
    if (!match) return '';
    const edit = /^(modificar|editar|cambiar|actualizar|edit|update|modify)$/.test(match[1]);
    if (/^(tarea|task|recordatorio|reminder)$/.test(match[2])) return edit ? '' : 'create_task';
    if (/^(nota|note)$/.test(match[2])) return edit ? '' : 'add_note';
    return (edit ? 'update_' : 'create_') + (/^(lead|contacto|contact|cliente)$/.test(match[2]) ? 'lead' : 'rep');
  }

  function isChatQuery(text) {
    return /[¿?]/.test(text) || /^(quien(?:es)?|que|como|cuand[oa]|cuant[oa]s?|donde|cual(?:es)?|por que|hay|mostra(?:me|r)?|muestra(?:me)?|busca(?:r|me)?|dame|decime|dime|quiero (?:ver|saber)|me (?:podes|decis|mostras)|podes|puedes|ver|list[ar]?|filtra[r]?|resumen|ayuda|hola|how|who|what|where|when|which|why|can you|show|find|look up|help|list|search|filter|leads|contactos|tareas|visitas|equipo|turnos|vendedores|pipeline|metricas|analiticas|tasks|contacts|sales reps|team|on shift)\b/.test(text) ||
      /^(?:correo|telefono|estado|vendedor|valor|notas|turno|email|phone|status|notes|shift) (?:de|del|of|for) /.test(text);
  }

  function formatField(key, value) {
    if (key === 'status') return stageLabel(value);
    if (key === 'priority') return priorityLabel(value);
    if (key === 'shift') return t('shift_' + value);
    if (key === 'active') return value ? say('sí', 'yes') : 'no';
    if (key === 'deal_value') return 'USD ' + value;
    return value || '—';
  }

  function stepOf(f) {
    return flowSteps[f.type][f.step];
  }

  function promptFor(f) {
    const who = f.lead || f.rep;
    if (f.review) {
      const lines = [say('Revisa antes de guardar', 'Review before saving') + ' · ' + t('flow_' + f.type)];
      if (who) lines.push([who.name, who.company, who.email || who.phone, '#' + who.id].filter(Boolean).join(' · '));
      if (f.type === 'create_task' && !who) lines.push(say('Sin contacto vinculado', 'No linked contact'));
      for (const [key, value] of Object.entries(f.data)) {
        if (key !== 'lead_id') lines.push(fieldLabel(key) + ' · ' + formatField(key, value));
      }
      if (f.type === 'create_lead') lines.push(say('Vendedor por asignación automática', 'Automatic rep assignment'));
      return lines.join('\n');
    }
    const [, prompt] = stepOf(f);
    return t('cf_' + prompt, {
      name: who?.name || f.data.name, field: fieldLabel(f.field), list: state.reps.map(r => r.name).join(', ') || '—',
    });
  }

  function renderChatControls() {
    const f = state.chatFlow;
    const chips = $('#copilot-chips');
    chips.scrollLeft = 0;
    for (const btn of chips.querySelectorAll('[data-prompt]')) btn.hidden = !!f && btn.dataset.prompt !== '4';
    chips.querySelectorAll('[data-flow]').forEach(b => b.remove());
    const control = (key, label) => {
      const btn = el('button', { class: 'c-chip', type: 'button', 'data-flow': key }, label);
      btn.addEventListener('click', () => askCopilot(label));
      chips.prepend(btn);
    };
    if (f) {
      control('cancel', say('Cancelar', 'Cancel'));
      if (f.review) control('confirm', say('Confirmar', 'Confirm'));
      else if (stepOf(f)[2]) control('skip', say('Saltar', 'Skip'));
    }
    $('#copilot-input').placeholder = f ? (f.review ? say('Confirmar o cancelar', 'Confirm or cancel') :
      t('flow_' + f.type) + ' · ' + (f.step + 1) + '/' + flowSteps[f.type].length) : t('copilot_ph');
    const busy = state.chatBusy;
    $('#copilot-form').setAttribute('aria-busy', String(busy));
    $('#copilot-input').readOnly = busy;
    for (const b of $$('#copilot-chips button, #copilot-form button, #agent-actions button')) b.disabled = busy;
    $('#agent-add').hidden = !!f;
    $('.tool-rule').hidden = !!f;
    chatShortcut.disabled = busy && state.activeTab === 'agent';
    $('#agent-status').textContent = busy ? t('agent_busy') : '';
    fitComposer();
  }

  async function findContact(kind, query) {
    const { res, data } = await api('/api/crm/copilot/resolve', {
      method: 'POST', body: JSON.stringify({ kind, query }),
    });
    if (!res.ok || !data?.ok) throw new Error('Lookup failed');
    if (data.ambiguous.length) chatReply(t('cf_ambiguous', { list: data.ambiguous.join('\n') }));
    else if (!data.match) chatReply(t('cf_' + kind + '_not_found', { q: query, list: state.reps.map(r => r.name).join(', ') }));
    return data.match;
  }

  function parseDueDate(text) {
    let date = text;
    if (/^(hoy|today|manana|tomorrow)$/.test(text)) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());
      const d = new Date(today + 'T12:00:00Z');
      if (/^(manana|tomorrow)$/.test(text)) d.setUTCDate(d.getUTCDate() + 1);
      date = d.toISOString().slice(0, 10);
    }
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().slice(0, 10) === date ? date : '';
  }

  async function handleChatFlowInput(f, raw, q) {
    if (f.review) {
      if (/^(confirmar|confirm)$/.test(q)) return saveChatChange(f);
      return chatReply(say('Usa Confirmar para guardar o Cancelar para descartar.', 'Choose Confirm to save or Cancel to discard.'));
    }
    const [step, , optional] = stepOf(f);
    const field = step === 'value' ? f.field : step;
    const skip = /^(saltar|omitir|skip|-)$/.test(q) || (optional && /^(no|ningun[oa]|none)$/.test(q));
    const invalid = () => chatReply(say('Revisa el dato ingresado. ', 'Please check this value. ') + promptFor(f));
    if ((skip && !optional) || /^(confirmar|confirm)$/.test(q)) return invalid();
    if (step === 'field') {
      const allowed = f.type === 'update_rep' ? ['phone', 'shift', 'active', 'email', 'name'] :
        ['status', 'priority', 'deal_value', 'assigned_to', 'phone', 'email', 'company'];
      f.field = allowed.find(key => key === q || fieldNames[key].map(fold).includes(q));
      if (!f.field) return invalid();
    } else if (!skip && (field === 'rep' || field === 'lead' || field === 'assigned_to')) {
      const match = await findContact(field === 'lead' ? 'lead' : 'rep', raw);
      if (!match) return;
      if (field === 'assigned_to') {
        if (!match.active) return chatReply(say(`${match.name} está INACTIVO (vacaciones / licencia / pausado). Elige un vendedor activo o actívalo primero en "Editar vendedor".`, `${match.name} is INACTIVE (vacation / sick leave / paused). Choose an active rep or reactivate them first with "Edit rep".`));
        f.data.assigned_to = match.name;
        f.ownerId = match.id;
      } else {
        f[field] = match;
        if (f.type === 'create_task') f.data.lead_id = match.id;
      }
    } else if (!skip) {
      let val = raw;
      const lengths = { name: f.type.endsWith('_rep') ? 120 : 140, company: 160, interest: 160, email: 254, phone: 40, title: 240 };
      if (raw.length > lengths[field]) return invalid();
      if (field === 'name' && (!/\p{L}/u.test(raw) || /[@<>?¿]|^(si|no|ninguno|ok|yes|nombre)$/.test(q))) return invalid();
      if (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return invalid();
      if (field === 'phone' && (!/^\+?[\d\s().-]+$/.test(raw) || !/^\d{7,15}$/.test(raw.replace(/\D/g, '')))) return invalid();
      if (field === 'deal_value') {
        const amount = q.replace(/^(?:usd|\$)\s*/, '');
        if (!/^\d+([.,]\d{1,2})?$/.test(amount)) return chatReply(t('cf_value_invalid'));
        val = Number(amount.replace(',', '.'));
        if (val > 10_000_000) return chatReply(t('cf_value_invalid'));
      } else if (field === 'due_date') {
        val = parseDueDate(q);
        if (!val) return chatReply(t('cf_date_invalid'));
      } else if (optionSets[field]) {
        const code = Object.keys(optionSets[field]).find(k => k === q || optionSets[field][k].includes(q));
        if (!code) return chatReply(t('cf_' + (field === 'shift' ? 'rep_shift' : field) + '_invalid'));
        val = field === 'active' ? code === 'true' : code;
      }
      f.data[field] = val;
    }
    f.step++;
    f.review = !stepOf(f);
    chatReply(promptFor(f));
  }

  async function saveChatChange(f) {
    // The change comes from a known form, never a URL, method or SQL from a chat response.
    const routes = {
      create_rep: ['team', 'rep'], update_rep: ['team/' + f.rep?.id, 'rep'],
      create_lead: ['leads', 'lead'], update_lead: ['leads/' + f.lead?.id, 'lead'],
      create_task: ['tasks', 'task'], add_note: ['leads/' + f.lead?.id + '/notes', 'note'],
    };
    const [path, key] = routes[f.type];
    const edit = f.type.startsWith('update_');
    state.chatFlow = null;
    let result;
    try {
      result = await api('/api/crm/' + path, {
        method: edit ? 'PATCH' : 'POST',
        body: JSON.stringify({ ...f.data, owner_id: f.ownerId }),
      });
    } catch {
      return chatReply(say('No pude verificar el guardado. Revisa la ficha antes de repetirlo.', 'Save unverified. Check the record before retrying.'), flowTabs[f.type]);
    }
    if (!state.authenticated) return;
    const { res, data } = result;
    const saved = data?.[key];
    if (!res.ok || !data?.ok) return chatReply(t('cf_error', { error: data?.error || t('save_failed') }));
    if (!saved?.id || (edit && saved.id !== f[key]?.id) || (f.lead && !edit && saved.lead_id !== f.lead.id) ||
        Object.entries(f.data).some(([k, v]) => {
          const got = String(saved[k] ?? '').trim();
          const exp = String(v ?? '').trim();
          return k === 'email' ? got.toLowerCase() !== exp.toLowerCase() : got !== exp;
        })) {
      return chatReply(say('La respuesta no coincide con el cambio. Revisa la ficha.', 'The response did not match the change. Check the record.'), flowTabs[f.type]);
    }
    const field = Object.keys(f.data)[0];
    const msg = edit ? t('cf_' + key + '_updated', { name: saved.name, field: fieldLabel(field), val: formatField(field, saved[field]) }) :
      key === 'rep' ? t('cf_rep_created', { name: saved.name, shift: t('shift_' + saved.shift), phone: saved.phone || '—' }) :
      key === 'lead' ? t('cf_lead_created', { name: saved.name, score: saved.lead_score, rep: saved.assigned_to || '—' }) :
      key === 'task' ? t('cf_task_created', { title: saved.title }) + (f.lead ? ' · ' + f.lead.name : '') :
      t('cf_note_added', { name: f.lead.name });
    if (key === 'lead' || key === 'rep') state.chatContext = { id: saved.id, kind: key };
    chatReply(msg, flowTabs[f.type]);
    try { await refreshAll(); } catch { chatReply(t('refresh_failed')); }
  }

  let chatTurn = 0;
  async function askCopilot(question) {
    const clean = question.trim();
    if (!clean || state.chatBusy || !state.authenticated) return;
    const q = fold(clean).replace(/[.!]+$/, '');
    closeAgentPopover();
    const input = agentInput;
    const f = state.chatFlow;
    const intent = detectChatFlowIntent(q);
    const direct = /^(asigna[r]?|reasigna[r]?|assign|reassign|mover|move|mueve|pasa[r]?|cambia[r]?|marca[r]?|set|update|editar?|agrega[r]?|crea[r]?|add|create|nueva|nuevo|new) /.test(q);
    const session = state.csrfToken;
    chatTurn++;
    stopDictation();
    state.chatBusy = true;
    renderChatControls();
    input.value = '';
    fitComposer();
    appendCopilotMsg('user', clean);
    window.speechSynthesis?.cancel();
    try {
      if (/^(cancelar|salir|stop|cancel|abort)$/.test(q)) {
        state.chatFlow = null;
        state.chatContext = null;
        return chatReply(t('cf_cancelled'));
      }
      if (intent) {
        if (f?.type === intent) return chatReply(promptFor(f));
        if (f) chatReply(t('cf_cancelled'));
        state.chatContext = null;
        state.chatFlow = { type: intent, data: {}, step: 0 };
        return chatReply(promptFor(state.chatFlow), flowTabs[intent]);
      }
      const selecting = state.chatContext?.choices?.some(c => [c.id, c.name, c.email].some(s => s && fold(s) === q));
      if (f && !direct && !selecting && !isChatQuery(q)) {
        if (f.review && /^(confirmar|confirm)$/.test(q) && state.activeTab !== 'agent') return;
        state.chatContext = null;
        return await handleChatFlowInput(f, clean, q);
      }
      const context = state.chatContext;
      state.chatContext = null;
      const effectiveMode = responseMode === 'auto' ? detectResponseMode(clean) : responseMode;
      const priorHistory = state.copilotHistory.slice(-8);
      const { res, data } = await api('/api/crm/copilot/chat', {
        method: 'POST',
        body: JSON.stringify({ question: clean, context, lang: window.SwiftI18n.getLang(), responseMode: effectiveMode, history: priorHistory }),
      });
      if (session !== state.csrfToken) return;
      if (!res.ok || !data?.ok) return chatReply(t('copilot_err'));
      if (data.proposal) {
        if (f) chatReply(t('cf_cancelled'));
        const draft = { ...data.proposal, review: true };
        if (draft.type === 'create_task' && !draft.lead) {
          draft.review = false;
          draft.step = 1;
        }
        state.chatFlow = draft;
        return chatReply(promptFor(draft));
      }
      if (data.action?.type === 'filter_leads') {
        for (const key of ['status', 'priority', 'source', 'search']) $('#filter-' + key).value = data.action[key] || '';
        await loadLeads(1);
      }
      state.chatContext = data.context || null;
      // An interruption is never the next field or a confirmation.
      const replyText = String(data.reply ?? data.answer ?? '');
      const suggestedTab = data.suggestedTab ?? data.suggested_tab ?? '';
      const learnedMemories = Array.isArray(data.learned_memories) ? data.learned_memories : [];
      state.copilotHistory.push({ role: 'user', body: clean }, { role: 'assistant', body: replyText });
      if (state.copilotHistory.length > 12) state.copilotHistory.splice(0, state.copilotHistory.length - 12);
      const reminder = f ? '\n\n' + (f.review ? promptFor(f) : say('Pendiente · ', 'Pending · ') + promptFor(f)) : '';
      appendCopilotMsg('assistant', replyText + reminder, suggestedTab, effectiveMode === 'scholar' && data.mode !== 'guide', learnedMemories);
      if ($('#copilot-autospeak').checked && replyText) speakText(replyText, true);
    } catch {
      chatReply(t('copilot_err'));
    } finally {
      state.chatBusy = false;
      renderChatControls();
      if (session === state.csrfToken && state.activeTab === 'agent' && window.matchMedia('(pointer:fine)').matches) input.focus({ preventScroll: true });
    }
  }

  $('#copilot-form').addEventListener('submit', (e) => {
    e.preventDefault();
    askCopilot($('#copilot-input').value);
  });

  $$('#copilot-chips .c-chip').forEach((btn) => {
    btn.addEventListener('click', () => askCopilot(t('copilot_chip_' + btn.dataset.prompt)));
  });

  // Hybrid Voice Input
  const micBtn = $('#copilot-mic-btn');
  let recognition = null;
  let micPending = false;

  function showRecording(active) {
    micBtn.classList.toggle('recording', active);
    micBtn.setAttribute('aria-pressed', String(active));
    micBtn.dataset.i18nLabel = active ? 'btn_stop' : 'btn_mic';
    micBtn.title = t(micBtn.dataset.i18nLabel);
    micBtn.setAttribute('aria-label', micBtn.title);
    $('#agent-status').textContent = active ? t('btn_listening') : '';
  }
  function stopDictation() {
    if (state.mediaRecorder?.state === 'recording') state.mediaRecorder.stop();
    if (recognition) {
      recognition.abort();
      recognition = null;
    }
    showRecording(false);
  }
  micBtn.addEventListener('click', async () => {
    if (micPending) return;
    if (state.recording || recognition) {
      if (recognition) recognition.stop();
      else stopDictation();
      return;
    }
    window.speechSynthesis?.cancel();
    const turn = chatTurn;
    if (state.voiceMode !== 'hybrid_openai' || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      return startBrowserSpeechRecognition();
    }
    micPending = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (turn !== chatTurn) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const chunks = [];
      const recorder = new MediaRecorder(stream);
      state.mediaRecorder = recorder;
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop());
        state.recording = false;
        state.mediaRecorder = null;
        if (turn !== chatTurn) return;
        showRecording(false);
        micPending = true;
        $('#agent-status').textContent = t('agent_busy');
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          const res = await fetch('/api/crm/copilot/transcribe', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': blob.type, 'X-CSRF-Token': state.csrfToken },
            body: blob,
          });
          const data = await res.json();
          if (turn !== chatTurn) return;
          if (!data?.ok || !data.text) throw new Error('No transcript');
          submitTranscript(data.text);
        } catch {
          if (turn === chatTurn) chatReply(t('agent_voice_error'));
        } finally {
          micPending = false;
          if (turn === chatTurn) showRecording(false);
        }
      };
      recorder.start();
      state.recording = true;
      showRecording(true);
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      if (turn === chatTurn) startBrowserSpeechRecognition();
    } finally {
      micPending = false;
    }
  });

  function submitTranscript(text) {
    if (state.activeTab !== 'agent') return;
    if (state.chatFlow?.review && /^(confirmar|confirm)[.!]?$/i.test(text.trim())) {
      chatReply(say('Usa el botón Confirmar para guardar.', 'Use the Confirm button to save.'));
      return;
    }
    askCopilot(text);
  }

  function startBrowserSpeechRecognition() {
    const SpeechRec = Reflect.get(window, 'SpeechRecognition') || Reflect.get(window, 'webkitSpeechRecognition');
    if (!SpeechRec) {
      appendCopilotMsg('assistant', t('copilot_no_voice'));
      return;
    }
    const rec = new SpeechRec();
    rec.lang = window.SwiftI18n?.getLang() === 'es' ? 'es-MX' : 'en-US';
    rec.interimResults = false;
    recognition = rec;
    showRecording(true);
    const started = chatTurn;
    rec.onresult = (ev) => {
      if (started !== chatTurn || !state.authenticated) return;
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) submitTranscript(transcript);
    };
    rec.onerror = () => {
      if (recognition === rec && started === chatTurn) chatReply(t('agent_voice_error'));
    };
    rec.onend = () => {
      if (recognition !== rec) return;
      recognition = null;
      showRecording(false);
    };
    try { rec.start(); } catch {
      rec.onend();
      chatReply(t('agent_voice_error'));
    }
  }

  let teamRequest = 0;
  async function loadTeam() {
    if (!isAdminRole()) return;
    const request = ++teamRequest;
    const { data } = await api('/api/crm/team');
    if (request !== teamRequest || !data?.ok) return;
    state.reps = data.reps || [];
    const clock = $('#team-clock-label');
    if (clock) {
      clock.textContent = t('team_clock_fmt', { hour: String(data.california_hour ?? 0).padStart(2, '0') });
    }
    const grid = $('#team-grid');
    clear(grid);
    for (const rep of data.reps || []) {
      const card = el('div', { class: `rep-card${rep.active ? '' : ' inactive'}` });
      const head = el('div', { class: 'rep-card-head' });
      const titleBox = el('div');
      titleBox.append(el('strong', {}, rep.name), el('small', {}, rep.email || ''));
      const statusBadge = el(
        'span',
        { class: `badge ${rep.on_shift_now ? 'on-shift' : 'off-shift'}` },
        rep.on_shift_now ? t('badge_on_shift') : t('badge_off_shift')
      );
      head.append(titleBox, statusBadge);

      const stats = el('div', { class: 'rep-stats' });
      for (const [val, lbl] of [
        [rep.assigned_leads || 0, t('rep_leads')],
        [rep.call_clicks || 0, t('rep_clicks')],
        [rep.leads_called || 0, t('rep_called')],
      ]) {
        const s = el('div', { class: 'rep-stat' });
        s.append(el('strong', {}, String(val)), el('span', {}, lbl));
        stats.appendChild(s);
      }

      const editRow = el('div', { class: 'rep-edit-row' });
      const phoneLabel = el('label', { class: 'muted' }, t('rep_line_label'));
      const phoneInput = el('input', { type: 'tel', value: rep.phone || '', maxlength: '40' });
      const shiftSelect = el('select');
      const optM = el('option', { value: 'morning' }, t('shift_morning'));
      const optA = el('option', { value: 'afternoon' }, t('shift_afternoon'));
      shiftSelect.append(optM, optA);
      shiftSelect.value = rep.shift || 'morning';
      editRow.append(phoneLabel, phoneInput, shiftSelect);

      const actionsRow = el('div', { class: 'rep-actions-row' });
      const toggleLabel = el('label', { class: 'rep-toggle' });
      const toggleCb = el('input', { type: 'checkbox' });
      toggleCb.checked = Boolean(rep.active);
      toggleLabel.append(toggleCb, el('span', {}, t('rep_active')));

      const saveBtn = el('button', { type: 'button', class: 'btn primary small' }, t('btn_save_rep'));
      const message = el('output', { class: 'form-error', 'aria-live': 'polite' });
      const saveRep = async (patch) => {
        if (!window.confirm(say(`¿Confirmas actualizar los datos de ${rep.name}?`, `Confirm updating ${rep.name}?`))) {
          toggleCb.checked = rep.active;
          return;
        }
        saveBtn.disabled = toggleCb.disabled = true;
        message.textContent = '';
        try {
          const { res, data } = await api(`/api/crm/team/${rep.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
          if (!res.ok || !data?.ok || data.rep?.id !== rep.id) throw new Error(data?.error || t('save_failed'));
          saveBtn.textContent = t('btn_saved');
          await loadTeam();
        } catch (err) {
          toggleCb.checked = rep.active;
          message.textContent = err.message || t('save_failed');
        } finally {
          saveBtn.disabled = toggleCb.disabled = false;
        }
      };
      saveBtn.addEventListener('click', () => {
        if (rep.active && !toggleCb.checked) {
          toggleCb.checked = true;
          void toggleRepAccess(rep);
          return;
        }
        saveRep({ phone: phoneInput.value.trim(), shift: shiftSelect.value, active: toggleCb.checked });
      });
      toggleCb.addEventListener('change', () => {
        if (rep.active && !toggleCb.checked) {
          toggleCb.checked = true;
          void toggleRepAccess(rep);
          return;
        }
        saveRep({ active: toggleCb.checked });
      });
      const openPanelBtn = el('button', { type: 'button', class: 'btn ghost small' }, t('rp_btn_open'));
      openPanelBtn.addEventListener('click', () => {
        switchTab('rep-panels');
        openRepPanel(rep.id);
      });
      actionsRow.append(toggleLabel, saveBtn, openPanelBtn, message);

      const lastCall = rep.last_click_at ? el('small', { class: 'muted' }, `${t('th_timestamp')}: ${fmtCaTime(rep.last_click_at)}`) : el('small', { class: 'muted' }, t('call_clicks_zero'));
      card.append(head, stats, editRow, actionsRow, lastCall);
      grid.appendChild(card);
    }

    const body = $('#team-clicks-body');
    clear(body);
    for (const c of data.recent_clicks || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, c.lead_name || c.lead_id),
        el('td', {}, c.lead_phone || '—'),
        el('td', {}, c.rep_name || '—'),
        el('td', {}, c.rep_phone || '—'),
        el('td', {}, c.clicked_by || '—'),
        el('td', {}, fmtCaTime(c.clicked_at))
      );
      body.appendChild(tr);
    }
    if (!data.recent_clicks?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '6', class: 'muted' }, t('no_call_clicks')));
      body.appendChild(tr);
    }
  }

  // ---------- Sales Rep Individual AI Panels ----------
  function isAdminRole() {
    const role = state.user?.role || '';
    return role === 'superadmin' || role === 'tenant_admin';
  }

  function makeMascotSvgNode() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '34');
    svg.setAttribute('height', '34');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#ci-mascot');
    svg.appendChild(use);
    return svg;
  }

  function repSlug(panel) {
    const codes = {rep_camila:'ethan',rep_ethan:'ethan', rep_lucas:'noah',rep_noah:'noah',
      rep_valentina:'liam',rep_liam:'liam',rep_mateo:'mason',rep_mason:'mason'};
    return codes[panel.id.replace(/^ind-main_/,'')] || panel.id;
  }

  function repDirectUrl(panel) {
    const key = repSlug(panel);
    const suffix=key===panel.id ? 'desk/?id='+encodeURIComponent(key) : key+'/';
    return location.origin+'/vendedor/'+suffix;
  }

  function formatRepActiveSub(panel) {
    return `${panel.email || ''}${panel.phone ? ` · ${panel.phone}` : ''}${panel.linked_account ? ` · @${panel.linked_account.username}` : ''}`;
  }

  function getUrlRepParam() {
    const qs = new URLSearchParams(window.location.search);
    return (qs.get('vendedor') || qs.get('rep') || '').trim().toLowerCase();
  }

  function findRepBySlugOrId(panels, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    return (
      panels.find((p) => p.id.toLowerCase() === q) ||
      panels.find((p) => repSlug(p) === q) ||
      null
    );
  }

  function repInitials(name) {
    return String(name || 'R')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || '')
      .join('');
  }

  function setRepSubView(view) {
    const allowed = ['timeline', 'leads', 'desk'];
    const target = allowed.includes(view) ? view : 'timeline';
    $$('.rp-subtab').forEach((btn) => btn.classList.toggle('active', btn.dataset.rpView === target));
    const tv = $('#rp-view-timeline');
    const lv = $('#rp-view-leads');
    const dv = $('#rp-view-desk');
    if (tv) tv.hidden = target !== 'timeline';
    if (lv) lv.hidden = target !== 'leads';
    if (dv) dv.hidden = target !== 'desk';
  }

  $$('.rp-subtab').forEach((btn) => {
    btn.addEventListener('click', () => setRepSubView(btn.dataset.rpView));
  });

  function renderRepPanelsGrid() {
    const grid = $('#rep-panels-grid');
    const overview = $('#rep-panels-overview');
    const chatView = $('#rep-panel-chat-view');
    const badge = $('#rp-role-badge');
    const sub = $('#rp-subtitle');
    if (!grid || !overview || !chatView) return;

    const admin = isAdminRole();
    if (badge) badge.textContent = t(admin ? 'rp_badge_admin' : 'rp_badge_rep');
    if (sub) sub.textContent = admin ? t('rp_sub_admin') : '';
    const addRepBtn = $('#rp-add-rep-btn');
    if (addRepBtn) {
      addRepBtn.hidden = !admin;
      addRepBtn.textContent = say('+ Agregar Vendedor', '+ Add Sales Rep');
    }

    clear(grid);
    if (!state.repPanels.length) {
      grid.appendChild(el('p', { class: 'muted' }, t('rp_no_rep_linked')));
      return;
    }

    for (const p of state.repPanels) {
      const inactive = !p.active;
      const card = el('div', { class: `rp-card${inactive ? ' is-inactive' : ''}` });
      const head = el('div', { class: 'rp-card-head' });
      const av = el('div', { class: 'rp-rep-initials' }, repInitials(p.name));
      const titleBox = el('div', { class: 'rp-card-title' });
      titleBox.append(
        el('strong', {}, p.name),
        el('small', {}, `${p.email || ''} · ${p.shift_start}:00–${p.shift_end}:00 PT`)
      );
      const shiftBadge = el(
        'span',
        { class: `badge ${inactive ? 'off-shift' : p.on_shift_now ? 'on-shift' : 'off-shift'}` },
        inactive ? say('Inactivo', 'Inactive') : p.on_shift_now ? t('badge_on_shift') : t('badge_off_shift')
      );
      head.append(av, titleBox, shiftBadge);

      const stats = el('div', { class: 'rp-stats' });
      for (const [val, lbl] of [
        [p.assigned_leads || 0, t('rp_stat_leads')],
        [p.open_leads || 0, t('rp_stat_open')],
        [p.call_clicks || 0, t('rp_stat_calls')],
        [p.message_count || 0, t('rp_stat_msgs')],
      ]) {
        const s = el('div', { class: 'rp-stat' });
        s.append(el('strong', {}, String(val)), el('span', {}, lbl));
        stats.appendChild(s);
      }

      const preview = el(
        'div',
        { class: 'rp-preview' },
        inactive
          ? say('Acceso revocado. Sesiones cerradas. Solo el dueño puede consultar el historial y exportarlo en PDF.', 'Access revoked. Sessions closed. Only the owner can inspect history and export PDF.')
          : (p.last_message_preview || t('rp_dark_sub_fmt', { name: p.name }))
      );

      const meta = el('div', { class: 'rp-card-meta' });
      const loginPill = el(
        'span',
        { class: `rp-login-pill${inactive ? ' revoked' : p.linked_account ? '' : ' missing'}` },
        inactive
          ? say('Acceso revocado', 'Access revoked')
          : p.linked_account
            ? t('rp_linked_as', { user: p.linked_account.username })
            : t('rp_no_login')
      );
      meta.append(loginPill, el('span', { class: 'muted' }, p.phone || ''));

      const actions = el('div', { class: 'rp-card-actions' });
      const openBtn = el('button', { type: 'button', class: 'btn primary small' }, t('rp_btn_open'));
      openBtn.addEventListener('click', () => openRepPanel(p.id, 'timeline'));
      const deskBtn = el('button', { type: 'button', class: 'btn ghost small' }, t('rp_btn_desk'));
      deskBtn.addEventListener('click', () => openRepPanel(p.id, 'desk'));
      const copyUrlBtn = el('button', { type: 'button', class: 'btn ghost small' }, t('rp_btn_copy_url'));
      copyUrlBtn.addEventListener('click', async () => {
        const url = repDirectUrl(p);
        try {
          await navigator.clipboard.writeText(url);
          copyUrlBtn.textContent = t('rp_url_copied');
          setTimeout(() => {
            copyUrlBtn.textContent = t('rp_btn_copy_url');
          }, 1800);
        } catch {
          window.prompt('URL:', url);
        }
      });
      actions.append(openBtn, deskBtn, copyUrlBtn);
      if (admin) {
        const loginBtn = el(
          'button',
          { type: 'button', class: 'btn ghost small' },
          p.linked_account ? t('rp_btn_edit_login') : t('rp_btn_login')
        );
        loginBtn.addEventListener('click', () => openRepAccountModal(p));
        actions.appendChild(loginBtn);

        const accessBtn = el(
          'button',
          { type: 'button', class: `btn ghost small${inactive ? '' : ' danger-outline'}` },
          inactive ? say('Reactivar acceso', 'Reactivate') : say('Revocar acceso', 'Revoke access')
        );
        accessBtn.addEventListener('click', () => toggleRepAccess(p));
        actions.appendChild(accessBtn);
      }

      card.append(head, stats, preview, meta, actions);
      grid.appendChild(card);
    }

    const urlParam = getUrlRepParam();
    if (urlParam && !state.urlRepHandled) {
      const target = findRepBySlugOrId(state.repPanels, urlParam);
      if (target) {
        state.urlRepHandled = true;
        switchTab('rep-panels');
        openRepPanel(target.id, 'desk');
        return;
      }
    }

    if (!admin && state.repPanels.length > 0 && !state.activeRepPanelId) {
      const ownPanel = state.repPanels.find((p) => p.id === state.user?.rep_id) || state.repPanels[0];
      if (ownPanel) openRepPanel(ownPanel.id, 'desk');
    }
  }

  function appendRepMessage(role, body, metaText = '', opts = {}) {
    const box = $('#rp-messages');
    const desk = $('#rp-view-desk');
    if (!box) return;
    if (desk) desk.classList.add('has-messages');
    const {learned = []} = opts;
    const row = el('div', { class: `rp-msg ${role === 'user' ? 'user' : 'assistant'}` });
    if (role !== 'user') {
      const av = el('div', { class: 'rp-msg-avatar' });
      av.appendChild(makeMascotSvgNode());
      row.appendChild(av);
    }
    const bubble = el('div', { class: 'rp-msg-bubble' });
    bubble.appendChild(document.createTextNode(String(body || '')));

    const repId=state.activeRepPanelId;
    if(role==='assistant') window.renderIndieTurn(bubble,opts,{
      es:spanish(),panel:true,repId,actorId:state.user?.id,
      api:(path,init)=>api((path.startsWith('/leads/')?'/api/crm':'/api/crm/rep-panels/'+encodeURIComponent(repId))+path,init),
      refresh:async()=>{
        if(repId!==state.activeRepPanelId) return;
        await Promise.all([refreshRepPanelActivity(repId),loadRepPanels(),loadLeads(),loadBoard(),loadTasks(),loadAnalytics()]);
      },
    });
    for(const m of learned) bubble.append(el('span',{class:'rp-action-badge'},m.fact||''));

    if (metaText) bubble.appendChild(el('span', { class: 'rp-msg-meta' }, metaText));
    row.appendChild(bubble);
    box.appendChild(row);
    box.scrollTop = box.scrollHeight;
  }

  function renderRepPanelHeader(panel) {
    if (!panel) return;
    const admin = isAdminRole();
    const loginBtn = $('#rp-manage-login-btn');
    if (loginBtn) {
      loginBtn.hidden = !admin;
      loginBtn.textContent = panel.linked_account ? t('rp_btn_edit_login') : t('rp_btn_login');
    }
    const exportPdfBtn = $('#rp-export-pdf-btn');
    if (exportPdfBtn) {
      exportPdfBtn.hidden = !admin;
      exportPdfBtn.textContent = say('Exportar PDF', 'Export PDF');
    }
    const toggleAccessBtn = $('#rp-toggle-access-btn');
    if (toggleAccessBtn) {
      toggleAccessBtn.hidden = !admin;
      const inactive = !panel.active;
      toggleAccessBtn.textContent = inactive ? say('Reactivar acceso', 'Reactivate') : say('Revocar acceso', 'Revoke access');
      toggleAccessBtn.classList.toggle('danger-outline', !inactive);
    }
    const addRepBtn = $('#rp-add-rep-btn');
    if (addRepBtn) {
      addRepBtn.hidden = !admin;
      addRepBtn.textContent = say('+ Agregar Vendedor', '+ Add Sales Rep');
    }
    const resetBtn = $('#rp-reset-chat-btn');
    const chatForm = $('#rp-chat-form');
    const chipsBar = $('#rp-chips');
    const roBanner = $('#rp-readonly-banner');
    if (resetBtn) resetBtn.hidden = admin;
    if (chatForm) chatForm.hidden = admin;
    if (chipsBar) chipsBar.hidden = admin;
    if (roBanner) roBanner.hidden = !admin;
    const firstName = panel.name.split(' ')[0] || panel.name;
    const initEl = $('#rp-active-initials');
    if (initEl) initEl.textContent = repInitials(panel.name);
    $('#rp-active-name').textContent = panel.name;
    $('#rp-active-sub').textContent = formatRepActiveSub(panel);
    const shiftEl = $('#rp-active-shift');
    if (shiftEl) {
      shiftEl.className = `badge ${panel.on_shift_now ? 'on-shift' : 'off-shift'}`;
      shiftEl.textContent = `${panel.on_shift_now ? t('badge_on_shift') : t('badge_off_shift')} · ${panel.shift_start}:00–${panel.shift_end}:00 PT`;
    }

    const greetEl = $('#rp-dark-greeting');
    if (greetEl) {
      const isEn = window.SwiftI18n?.getLang?.() === 'en';
      clear(greetEl);
      greetEl.append(
        document.createTextNode(isEn ? `Hi ${firstName}, what shall we review ` : `Hola ${firstName}, ¿qué revisamos `),
        el('em', {}, isEn ? 'today?' : 'hoy?')
      );
    }
    const subEl = $('#rp-dark-sub');
    if (subEl) subEl.textContent = t('rp_dark_sub_fmt', { name: panel.name });

    const kpis = $('#rp-active-kpis');
    if (kpis) {
      clear(kpis);
      for (const [lbl, val] of [
        [t('rp_stat_leads'), panel.assigned_leads || 0],
        [t('rp_stat_open'), panel.open_leads || 0],
        [t('rp_stat_calls'), panel.call_clicks || 0],
        [t('rp_stat_msgs'), panel.message_count || 0],
      ]) {
        const chip = el('span', { class: 'rp-kpi-chip' });
        chip.append(document.createTextNode(`${lbl}: `), el('b', {}, String(val)));
        kpis.appendChild(chip);
      }
    }
  }

  let panelVersion=0;
  async function refreshRepPanelActivity(repId, opts = {}) {
    const version=++panelVersion;
    const { preserveChat = false } = opts || {};
    const panel = state.repPanels.find((r) => r.id === repId);
    const { data } = await api(`/api/crm/rep-panels/${encodeURIComponent(repId)}/activity`);
    if (!data?.ok || version!==panelVersion || repId!==state.activeRepPanelId) return;
    for(let page=2;data.hasMore;page++){
      const next=await api(`/api/crm/rep-panels/${encodeURIComponent(repId)}/activity?page=${page}`);
      if(!next.data?.ok || version!==panelVersion || repId!==state.activeRepPanelId) return;
      data.leads.push(...next.data.leads);
      data.hasMore=next.data.hasMore;
    }

    const tlList = $('#rp-timeline-list');
    if (tlList) {
      clear(tlList);
      const timeline = data.timeline || [];
      if (!timeline.length) {
        tlList.appendChild(el('p', { class: 'muted' }, t('rp_tl_empty')));
      } else {
        for (const item of timeline) {
          const row = el('div', { class: 'rp-tl-row' });
          row.appendChild(el('span', { class: `rp-tl-dot ${item.type || ''}` }));
          const body = el('div', { class: 'rp-tl-body' });
          const head = el('div', { class: 'rp-tl-head' });
          head.append(
            el('span', { class: 'rp-tl-type' }, t(`rp_tl_${item.type}`) || item.type),
            el('span', { class: 'rp-tl-time' }, item.at ? fmtCaTime(item.at) : '')
          );
          body.append(
            head,
            el('div', { class: 'rp-tl-title' }, item.title || ''),
            el('div', { class: 'rp-tl-detail' }, item.detail || '')
          );
          if (item.lead_id) {
            row.style.cursor = 'pointer';
            row.addEventListener('click', () => openLeadDrawer(item.lead_id));
          }
          row.appendChild(body);
          tlList.appendChild(row);
        }
      }
    }

    const leadsBody = $('#rp-leads-body');
    if (leadsBody) {
      clear(leadsBody);
      const repLeads = data.leads || [];
      if (!repLeads.length) {
        const tr = el('tr');
        tr.appendChild(el('td', { colspan: '6', class: 'muted' }, t('rp_leads_empty')));
        leadsBody.appendChild(tr);
      } else {
        for (const l of repLeads) {
          const tr = el('tr');
          tr.style.cursor = 'pointer';
          tr.addEventListener('click', () => openLeadDrawer(l.id));
          const progressText = l.latest_note
            ? `${l.latest_note.body} (${t('rp_notes_count', { n: l.notes_count })})`
            : l.first_contacted_at
              ? t('rp_contacted_at', { time: fmtCaTime(l.first_contacted_at) })
              : l.call_clicks > 0
                ? t('rp_calls_count', { n: l.call_clicks })
                : '—';
          tr.append(
            el('td', {}, `${l.name}${l.city ? ` · ${l.city}` : ''}`),
            el('td', {}, [l.phone, l.email].filter(Boolean).join(' · ') || '—'),
            el('td', {}, l.created_at ? fmtCaTime(l.created_at) : '—'),
            el('td', {}, sourceLabel(l.source || 'contact_form')),
            el('td', {}, stageLabel(l.status || 'new')),
            el('td', {}, progressText)
          );
          leadsBody.appendChild(tr);
        }
      }
    }

    if (!preserveChat) {
      const box = $('#rp-messages');
      const desk = $('#rp-view-desk');
      clear(box);
      const msgs = data.agent_messages || [];
      if (!msgs.length) {
        if (desk) desk.classList.remove('has-messages');
      } else {
        if (desk) desk.classList.add('has-messages');
        for (const m of msgs) {
          appendRepMessage(
            m.role,
            m.body,
            m.role === 'assistant' ? 'Indie · IND Construction' : m.author_username || panel?.name || '',m
          );
        }
      }
    }
  }

  function closeRepPanel(opts = {}) {
    const { pushHistory = true } = opts;
    state.activeRepPanelId = '';
    const chatView = $('#rep-panel-chat-view');
    const overview = $('#rep-panels-overview');
    if (chatView) chatView.hidden = true;
    if (overview) overview.hidden = false;
    if (pushHistory && window.history?.pushState) {
      window.history.pushState({ tab: 'rep-panels', repId: '' }, '', `${window.location.pathname}${window.location.search}#rep-panels`);
    }
    loadRepPanels();
  }

  async function openRepPanel(repId, initialView = '', opts = {}) {
    const panel = state.repPanels.find((r) => r.id === repId);
    if (!panel) return;
    if(state.activeRepPanelId!==repId) {
      for(const sel of ['#rp-messages','#rp-timeline-list','#rp-leads-body']) clear($(sel));
      $('#rp-chat-input').value='';
    }
    state.activeRepPanelId = repId;
    const overview = $('#rep-panels-overview');
    const chatView = $('#rep-panel-chat-view');
    const backBtn = $('#rp-back-btn');
    const admin = isAdminRole();
    const subView = initialView || (admin ? 'timeline' : 'desk');
    if (overview) overview.hidden = true;
    if (chatView) chatView.hidden = false;
    if (backBtn) backBtn.hidden = !admin;

    if (!opts.fromPopState && admin && window.history?.pushState) {
      window.history.pushState({ tab: 'rep-panels', repId, subView }, '', `${window.location.pathname}${window.location.search}#rep-panels/${encodeURIComponent(repId)}`);
    }

    renderRepPanelHeader(panel);
    setRepSubView(subView);
    await refreshRepPanelActivity(repId, { preserveChat: false });
  }

  async function loadRepPanels() {
    const { data } = await api('/api/crm/rep-panels');
    if (!data?.ok) return;
    state.repPanels = data.panels || [];
    renderRepPanelsGrid();
    if (state.activeRepPanelId && !$('#rep-panel-chat-view')?.hidden) {
      const stillExists = state.repPanels.find((r) => r.id === state.activeRepPanelId);
      if (stillExists) renderRepPanelHeader(stillExists);
    }
  }

  async function sendRepPanelChat(text) {
    if (isAdminRole()) return;
    const repId = state.activeRepPanelId;
    const clean = String(text || '').trim();
    if (!repId || !clean || $('#rp-chat-send').disabled) return;
    const input = $('#rp-chat-input');
    const sendBtn = $('#rp-chat-send');
    if (input) input.value = '';
    if (sendBtn) sendBtn.disabled = true;
    appendRepMessage('user', clean, state.user?.username || '');
    try {
      const lang = window.SwiftI18n?.getLang?.() || 'es';
      const { res, data } = await api(`/api/crm/rep-panels/${encodeURIComponent(repId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ question: clean, lang }),
      });
      if (state.activeRepPanelId!==repId) return;
      if (!res.ok || !data?.ok) {
        appendRepMessage('assistant', data?.error || t('save_failed'), 'Indie');
      } else {
        const actions = Array.isArray(data.executed_actions) ? data.executed_actions : [];
        const learned = Array.isArray(data.learned_memories) ? data.learned_memories : [];
        const draft = data.draft || null;
        appendRepMessage(
          'assistant',
          data.assistant_message?.body || data.reply || '',
          'Indie · IND Construction',
          { ...data.assistant_message, learned, draft }
        );
        await loadRepPanels();
        await refreshRepPanelActivity(repId, { preserveChat: true });
        if (actions.length) {
          await Promise.all([loadLeads(), loadBoard(), loadTasks(), loadAnalytics()]);
        }
      }
    } finally {
      if (sendBtn) sendBtn.disabled = false;
      input?.focus();
    }
  }

  function openRepAccountModal(panel) {
    const dlg = $('#rep-account-modal');
    if (!dlg || !panel) return;
    $('#rp-account-rep-id').value = panel.id;
    $('#rp-account-username').value = panel.linked_account?.username || (panel.email ? panel.email.split('@')[0] : '');
    $('#rp-account-password').value = '';
    $('#rp-account-password').required = !panel.linked_account;
    $('#rp-account-desc').textContent = `${panel.name} (${panel.email || ''})`;
    $('#rp-account-pass-hint').textContent = t(panel.linked_account ? 'rp_modal_pass_keep' : 'rp_modal_pass_new');
    $('#rp-account-error').textContent = '';
    dlg.showModal();
  }

  $('#rp-back-btn')?.addEventListener('click', () => {
    closeRepPanel({ pushHistory: true });
  });

  $('#rp-manage-login-btn')?.addEventListener('click', () => {
    const panel = state.repPanels.find((r) => r.id === state.activeRepPanelId);
    if (panel) openRepAccountModal(panel);
  });

  function escapePdfHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatPtAndUtc(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return String(iso || '');
    const pt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).format(d);
    const utc = d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    return `${pt} (${utc})`;
  }

  async function exportRepChatPdf(repId) {
    if (!isAdminRole() || !repId) return;
    const btn = $('#rp-export-pdf-btn');
    if (btn) btn.disabled = true;
    try {
      const { res, data } = await api(`/api/crm/rep-panels/${encodeURIComponent(repId)}/export?archive=1`);
      if (!res.ok || !data?.ok) {
        window.alert(data?.error || say('No se pudo exportar el chat.', 'Could not export chat transcript.'));
        return;
      }
      const rep = data.rep || {};
      const activeMsgs = Array.isArray(data.messages) ? data.messages : [];
      const archivedMsgs = Array.isArray(data.archived_messages) ? data.archived_messages : [];
      const renderSection = (title, list) => {
        if (!list.length) return '';
        const rows = list
          .map((m) => {
            const isRep = m.role === 'user';
            const label = isRep ? escapePdfHtml(m.author_name || rep.name || 'Sales Rep') : 'Indie AI';
            const when = escapePdfHtml(formatPtAndUtc(m.created_at));
            const body = escapePdfHtml(m.body || '').replace(/\n/g, '<br>');
            return `<div class="msg ${isRep ? 'rep' : 'ai'}">
              <div class="meta"><strong>${label}</strong><span>${when}</span></div>
              <div class="body">${body}</div>
            </div>`;
          })
          .join('');
        return `<h2>${escapePdfHtml(title)} (${list.length})</h2>${rows}`;
      };
      const statusLabel = rep.active ? 'ACTIVE' : 'INACTIVE / REVOKED';
      const exportedStamp = escapePdfHtml(formatPtAndUtc(data.exported_at));
      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>IND Construction — Chat Export — ${escapePdfHtml(rep.name || 'Rep')}</title>
<style>
  @page { margin: 16mm; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #1a1d20; margin: 0; padding: 24px; line-height: 1.45; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #f04a23; padding-bottom: 14px; margin-bottom: 18px; gap: 16px; }
  .brand { font-size: 20px; font-weight: 900; letter-spacing: -0.02em; }
  .brand span { color: #f04a23; }
  .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 800; background: ${rep.active ? '#dcfce7' : '#fee2e2'}; color: ${rep.active ? '#166534' : '#991b1b'}; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 20px; font-size: 12.5px; background: #f6f6f4; border: 1px solid #e2e2dc; border-radius: 8px; padding: 12px 14px; margin-bottom: 20px; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.05em; color: #4b5563; border-bottom: 1px solid #e2e2dc; padding-bottom: 6px; margin: 22px 0 12px; }
  .msg { border: 1px solid #e2e2dc; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; page-break-inside: avoid; }
  .msg.rep { border-left: 4px solid #f04a23; background: #fffaf8; }
  .msg.ai { border-left: 4px solid #1a1d20; background: #ffffff; }
  .meta { display: flex; justify-content: space-between; gap: 10px; font-size: 11.5px; color: #4b5563; margin-bottom: 5px; }
  .body { font-size: 13px; color: #1a1d20; word-wrap: break-word; }
  .empty { color: #6b7280; font-style: italic; font-size: 13px; }
  .footer { margin-top: 26px; font-size: 11px; color: #6b7280; border-top: 1px solid #e2e2dc; padding-top: 10px; display: flex; justify-content: space-between; }
  @media print { body { padding: 0; } .no-print { display: none; } }
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="brand">IND <span>CONSTRUCTION</span></div>
      <div style="font-size:12px;color:#4b5563;margin-top:2px">Confidential Owner Export · Sales Rep AI Chat Transcript</div>
    </div>
    <div style="text-align:right">
      <span class="badge">${statusLabel}</span>
      <div style="font-size:11px;color:#6b7280;margin-top:5px">Exported: ${exportedStamp}</div>
    </div>
  </div>
  <div class="grid">
    <div><strong>Sales Rep:</strong> ${escapePdfHtml(rep.name || '')}</div>
    <div><strong>Email:</strong> ${escapePdfHtml(rep.email || '—')}</div>
    <div><strong>Phone:</strong> ${escapePdfHtml(rep.phone || '—')}</div>
    <div><strong>Shift:</strong> ${escapePdfHtml(`${rep.shift_start ?? ''}:00–${rep.shift_end ?? ''}:00 PT`)}</div>
    <div><strong>Exported By:</strong> ${escapePdfHtml(data.exported_by || 'Owner')}</div>
    <div><strong>Total Messages:</strong> ${activeMsgs.length + archivedMsgs.length}</div>
  </div>
  ${activeMsgs.length || archivedMsgs.length
    ? renderSection('Current Conversation', activeMsgs) + renderSection('Archived Conversation', archivedMsgs)
    : '<p class="empty">No AI chat messages recorded for this sales rep yet.</p>'}
  <div class="footer">
    <span>IND Construction · Owner Supervision Report</span>
    <span>Private &amp; Confidential — Owner Only</span>
  </div>
</body>
</html>`;
      const win = window.open('', '_blank', 'width=920,height=740');
      if (!win) {
        window.alert(say('Permite las ventanas emergentes para guardar el PDF.', 'Please allow pop-ups to save the PDF.'));
        return;
      }
      win.document.open();
      win.document.write(html);
      win.document.close();
      setTimeout(() => {
        try { win.focus(); win.print(); } catch {}
      }, 250);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('#rp-export-pdf-btn')?.addEventListener('click', () => {
    exportRepChatPdf(state.activeRepPanelId);
  });

  async function toggleRepAccess(panel) {
    if (!isAdminRole() || !panel) return;
    if (!panel.active) {
      if (!window.confirm(say(`¿Reactivar el acceso de ${panel.name} a su escritorio IA?`, `Reactivate ${panel.name}'s access to their AI desk?`))) return;
      const { res, data } = await api(`/api/crm/team/${encodeURIComponent(panel.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: true }),
      });
      if (!res.ok || !data?.ok) {
        window.alert(data?.error || t('save_failed'));
        return;
      }
      await Promise.all([loadRepPanels(), loadTeam()]);
      return;
    }
    const dlg = $('#rep-deactivate-modal');
    if (!dlg) return;
    $('#rp-deactivate-rep-id').value = panel.id;
    $('#rp-deactivate-desc').textContent = say(
      `Se revocará inmediatamente el acceso de ${panel.name} (${panel.email || ''}). Sus sesiones activas se cerrarán al instante.`,
      `${panel.name}'s access (${panel.email || ''}) will be revoked immediately and all active sessions will be terminated.`
    );
    const sel = $('#rp-reassign-select');
    clear(sel);
    sel.append(el('option', { value: '' }, say('Dejar sin asignar (para revisar luego)', 'Leave unassigned (review later)')));
    const pool = state.repPanels.length ? state.repPanels : state.reps;
    for (const other of pool.filter((r) => r.active && r.id !== panel.id)) {
      sel.append(el('option', { value: other.id }, `${other.name} (${other.email || ''})`));
    }
    $('#rp-deactivate-error').textContent = '';
    dlg.showModal();
  }

  $('#rp-toggle-access-btn')?.addEventListener('click', () => {
    const panel = state.repPanels.find((r) => r.id === state.activeRepPanelId);
    if (panel) toggleRepAccess(panel);
  });

  const closeDeactivateDialog = () => $('#rep-deactivate-modal')?.close();
  $('#rp-deactivate-close')?.addEventListener('click', closeDeactivateDialog);
  $('#rp-deactivate-cancel')?.addEventListener('click', closeDeactivateDialog);
  $('#rep-deactivate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#rp-deactivate-error');
    errEl.textContent = '';
    const fd = new FormData(e.currentTarget);
    const repId = String(fd.get('rep_id') || '');
    const reassignTo = String(fd.get('reassign_to') || '');
    const { res, data } = await api(`/api/crm/team/${encodeURIComponent(repId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ active: false, reassign_to: reassignTo }),
    });
    if (!res.ok || !data?.ok) {
      errEl.textContent = data?.error || t('save_failed');
      return;
    }
    closeDeactivateDialog();
    await Promise.all([loadRepPanels(), loadTeam(), loadLeads(), loadBoard(), loadTasks()]);
  });

  const closeCreateDialog = () => $('#rep-create-modal')?.close();
  $('#rp-add-rep-btn')?.addEventListener('click', () => {
    if (!isAdminRole()) return;
    $('#rep-create-form')?.reset();
    $('#rp-create-error').textContent = '';
    $('#rep-create-modal')?.showModal();
  });
  $('#rp-create-close')?.addEventListener('click', closeCreateDialog);
  $('#rp-create-cancel')?.addEventListener('click', closeCreateDialog);
  $('#rep-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#rp-create-error');
    errEl.textContent = '';
    const fd = new FormData(e.currentTarget);
    const shift = String(fd.get('shift') || 'morning');
    const payload = {
      name: String(fd.get('name') || '').trim(),
      email: String(fd.get('email') || '').trim(),
      phone: String(fd.get('phone') || '').trim(),
      shift,
      shift_start: shift === 'morning' ? 8 : 14,
      shift_end: shift === 'morning' ? 14 : 18,
      active: true,
    };
    const { res, data } = await api('/api/crm/team', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok || !data?.ok || !data.rep?.id) {
      errEl.textContent = data?.error || t('save_failed');
      return;
    }
    const username = String(fd.get('username') || '').trim();
    const password = String(fd.get('password') || '');
    if (username && password) {
      const accRes = await api('/api/crm/team/accounts', {
        method: 'POST',
        body: JSON.stringify({ rep_id: data.rep.id, username, password }),
      });
      if (!accRes.res.ok || !accRes.data?.ok) {
        errEl.textContent = accRes.data?.error || say('Vendedor creado, pero no se pudo crear su usuario.', 'Rep created, but login account failed.');
        await Promise.all([loadRepPanels(), loadTeam()]);
        return;
      }
    }
    closeCreateDialog();
    await Promise.all([loadRepPanels(), loadTeam()]);
  });

  $('#rp-reset-chat-btn')?.addEventListener('click', async () => {
    if (isAdminRole()) return;
    const panel = state.repPanels.find((r) => r.id === state.activeRepPanelId);
    if (!panel) return;
    if (!window.confirm(t('rp_confirm_reset', { name: panel.name }))) return;
    const { res } = await api(`/api/crm/rep-panels/${encodeURIComponent(panel.id)}/messages`, { method: 'DELETE' });
    if (res.ok) {
      await loadRepPanels();
      await openRepPanel(panel.id);
    }
  });

  $('#rp-chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    sendRepPanelChat($('#rp-chat-input')?.value || '');
  });

  $$('[data-rp-chip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendRepPanelChat(btn.textContent || '');
    });
  });

  const closeRepDialog = () => $('#rep-account-modal')?.close();
  $('#rp-account-close')?.addEventListener('click', closeRepDialog);
  $('#rp-account-cancel')?.addEventListener('click', closeRepDialog);
  $('#rep-account-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#rp-account-error');
    errEl.textContent = '';
    const fd = new FormData(e.currentTarget);
    const payload = {
      rep_id: String(fd.get('rep_id') || ''),
      username: String(fd.get('username') || '').trim(),
      password: String(fd.get('password') || ''),
    };
    const { res, data } = await api('/api/crm/team/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok || !data?.ok) {
      errEl.textContent = data?.error || t('save_failed');
      return;
    }
    closeRepDialog();
    await loadRepPanels();
    if (state.activeRepPanelId === payload.rep_id) {
      const updated = state.repPanels.find((r) => r.id === payload.rep_id);
      if (updated) {
        $('#rp-active-sub').textContent = formatRepActiveSub(updated);
      }
    }
  });

  // ---------- All Agent Conversations (Logged-in vs Guests) ----------
  function renderConversationsList() {
    const listEl = $('#conv-list');
    if (!listEl) return;
    const { logged_in = [], guests = [], total_messages = 0 } = state.convData || {};

    const kpis = $('#conv-kpis');
    if (kpis) {
      renderKpis(kpis, [
        { label: t('conv_kpi_total'), value: logged_in.length + guests.length },
        { label: t('conv_kpi_logged'), value: logged_in.length },
        { label: t('conv_kpi_guests'), value: guests.length },
        { label: t('conv_kpi_msgs'), value: total_messages },
      ]);
    }
    const cLogged = $('#conv-count-logged');
    const cGuests = $('#conv-count-guests');
    if (cLogged) cLogged.textContent = String(logged_in.length);
    if (cGuests) cGuests.textContent = String(guests.length);

    $$('.conv-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.convMode === state.convMode);
    });

    const q = String($('#conv-search')?.value || '').trim().toLowerCase();
    const rawItems = state.convMode === 'guests' ? guests : logged_in;
    const items = q
      ? rawItems.filter((item) => {
          const hay = [
            item.full_name,
            item.email,
            item.city,
            item.label,
            item.id,
            item.last_message,
            item.first_user_message,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        })
      : rawItems;

    clear(listEl);
    if (!items.length) {
      listEl.appendChild(el('p', { class: 'conv-empty' }, t('conv_empty_list')));
      return;
    }

    for (const item of items) {
      const isSelected =
        state.convSelected &&
        state.convSelected.kind === item.kind &&
        state.convSelected.id === item.id;
      const btn = el('button', {
        type: 'button',
        class: `conv-item${isSelected ? ' active' : ''}`,
      });
      const top = el('div', { class: 'conv-item-top' });
      const title = item.kind === 'client' ? item.full_name : item.label;
      top.append(
        el('strong', {}, title),
        el('span', { class: 'muted' }, t('conv_msgs_fmt', { n: item.message_count || 0 }))
      );
      const subText =
        item.kind === 'client'
          ? [item.email, item.city].filter(Boolean).join(' · ')
          : `${(item.lang || 'es').toUpperCase()} · ${item.page_url || '/'}`;
      const preview =
        item.last_message || item.first_user_message || (item.kind === 'client' ? item.email : '');
      const foot = el('div', { class: 'conv-item-foot' });
      foot.append(
        el('span', {}, item.last_message_at ? fmtCaTime(item.last_message_at) : ''),
        item.kind === 'client'
          ? el('span', { class: 'rp-login-pill' }, stageLabel(item.lead_status || 'new'))
          : el('span', { class: 'rp-login-pill missing' }, t('conv_guest_pill'))
      );
      btn.append(
        top,
        el('div', { class: 'conv-item-sub' }, subText),
        el('div', { class: 'conv-item-preview' }, preview),
        foot
      );
      btn.addEventListener('click', () => openAgentConversation(item.kind, item.id));
      listEl.appendChild(btn);
    }
  }

  async function openAgentConversation(kind, id) {
    state.convSelected = { kind, id };
    renderConversationsList();
    const { res, data } = await api(
      `/api/crm/agent-conversations/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`
    );
    const emptyEl = $('#conv-empty');
    const detailEl = $('#conv-detail');
    const threadEl = $('#conv-thread');
    if (!res.ok || !data?.ok) {
      if (emptyEl) emptyEl.hidden = false;
      if (detailEl) detailEl.hidden = true;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;
    if (detailEl) detailEl.hidden = false;

    const meta = data.meta || {};
    $('#conv-detail-title').textContent =
      kind === 'client' ? meta.full_name || meta.email : meta.label || id;
    $('#conv-detail-meta').textContent =
      kind === 'client'
        ? [meta.email, meta.phone, meta.city].filter(Boolean).join(' · ')
        : `${(meta.lang || 'es').toUpperCase()} · ${meta.page_url || '/'} · ${meta.id || ''}`;
    const badgeEl = $('#conv-detail-badge');
    badgeEl.className = `rp-login-pill${kind === 'guest' ? ' missing' : ''}`;
    badgeEl.textContent = t(kind === 'client' ? 'conv_badge_logged' : 'conv_badge_guest');

    clear(threadEl);
    for (const m of data.messages || []) {
      const row = el('div', { class: `rp-msg ${m.role === 'user' ? 'user' : 'assistant'}` });
      if (m.role !== 'user') {
        const av = el('div', { class: 'rp-msg-avatar' });
        av.appendChild(makeMascotSvgNode());
        row.appendChild(av);
      }
      const bubble = el('div', { class: 'rp-msg-bubble' }, m.content || '');
      const metaRow = el('span', { class: 'rp-msg-meta' });
      metaRow.appendChild(
        document.createTextNode(
          `${m.role === 'user' ? (kind === 'client' ? meta.full_name || t('conv_client_fallback') : t('conv_visitor_fallback')) : 'Indie'} · ${
            m.created_at ? fmtCaTime(m.created_at) : ''
          }`
        )
      );
      if (m.archived) {
        metaRow.appendChild(el('span', { class: 'conv-archived-pill' }, t('conv_archived_tag')));
      }
      bubble.appendChild(metaRow);
      row.appendChild(bubble);
      threadEl.appendChild(row);
    }
    threadEl.scrollTop = threadEl.scrollHeight;
  }

  async function loadAgentConversations() {
    if (!isAdminRole()) return;
    const { data } = await api('/api/crm/agent-conversations');
    if (!data?.ok) return;
    state.convData = {
      logged_in: data.logged_in || [],
      guests: data.guests || [],
      total_messages: Number(data.total_messages || 0),
    };
    renderConversationsList();
  }

  $$('.conv-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.convMode = btn.dataset.convMode === 'guests' ? 'guests' : 'logged_in';
      state.convSelected = null;
      const emptyEl = $('#conv-empty');
      const detailEl = $('#conv-detail');
      if (emptyEl) emptyEl.hidden = false;
      if (detailEl) detailEl.hidden = true;
      renderConversationsList();
    });
  });

  $('#conv-search')?.addEventListener('input', () => {
    renderConversationsList();
  });

  async function refreshAll() {
    await Promise.all([
      loadLeads(),
      loadBoard(),
      loadAnalytics(),
      loadWebhooks(),
      loadTasks(),
      loadTeam(),
      loadRepPanels(),
      loadAgentConversations(),
      loadSupport(),
    ]);
  }

  const reviewDialog=$('#review-dialog');
  const reviewList=$('#review-list');
  let reviewRequest=0;
  async function reviewEntries(archive=false) {
    if (!isAdminRole()) return;
    const rep=state.activeRepPanelId;
    const version=++reviewRequest;
    $('#review-title').textContent=archive?t('rp_archive'):t('review_memories');
    reviewList.textContent=say('Cargando…','Loading…');
    if (!reviewDialog.open) reviewDialog.showModal();
    try {
      const {data}=await api(archive?'/api/crm/rep-panels/'+encodeURIComponent(rep)+'/messages?archive=1':'/api/crm/memories');
      if (version!==reviewRequest || !isAdminRole()) return;
      if(!data?.ok) throw Error();
      clear(reviewList);
      const entries=archive?data.messages:data.memories;
      reviewList.append(el('p',{class:'muted'},archive ?
        say('Últimos 150 mensajes archivados','Last 150 archived messages') :
        say('Últimos 100 recuerdos. Las reglas del equipo se comparten con todos los vendedores.','Last 100 memories. Team rules are shared with all sales reps.')));
      if(!entries.length) reviewList.append(el('p',{},say('Sin registros','No records')));
      for (const item of entries){
        const row=el('section');
        if(archive){
          row.append(el('strong',{},(item.author_username || item.role)+' · '+fmtCaTime(item.created_at)),el('p',{},item.body));
          if(item.proposal) {
            row.append(el('small',{},[item.proposal.state,item.proposal.reviewedBy,item.proposal.reviewedAt].filter(Boolean).join(' · ')));
            for(const action of item.proposal.actions) row.append(el('p',{},[action.lead_name,action.status,action.priority,action.title,action.body].filter(Boolean).join(' · ')));
          }
        }else{
          row.append(el('strong',{},(item.lead_name || item.rep_name || 'IND')+' · '+item.category),el('p',{},item.fact));
          const choice=el('select',{'aria-label':say('Visibilidad','Audience')});
          const scopes=[['private',say('Solo administración','Management only')],['sales',item.scope_type==='admin'?say('Todo el equipo','Whole team'):say('Vendedor asignado','Assigned seller')]];
          if(item.scope_type==='client') scopes.push(['client',say('Cliente y vendedor','Customer and seller')]);
          for(const [value,text] of scopes)choice.append(el('option',{value},text));
          choice.value=item.audience;
          const remove=el('button',{type:'button',class:'btn ghost small'},say('Eliminar','Delete'));
          const change=async method=>{
            if (!confirm((method==='PATCH'?choice.selectedOptions[0].textContent:remove.textContent)+'\n\n'+item.fact)) {
              choice.value=item.audience;
              return;
            }
            choice.disabled=remove.disabled=true;
            try {
              const r=await api('/api/crm/memories/'+encodeURIComponent(item.id),{method,body:JSON.stringify({audience:choice.value})});
              if(!r.data?.ok) throw Error();
              if(reviewDialog.open) await reviewEntries();
            }catch{ choice.value=item.audience; alert(t('save_failed')); }
            finally{choice.disabled=remove.disabled=false;}
          };
          choice.addEventListener('change',()=>change('PATCH'));
          remove.addEventListener('click',()=>change('DELETE'));
          row.append(choice,remove);
        }
        reviewList.append(row);
      }
    }catch{reviewList.textContent=say('No se pudo cargar.','Could not load records.');}
  }
  $('#review-memories').addEventListener('click',()=>reviewEntries());
  $('#rp-archive').addEventListener('click',()=>reviewEntries(true));

  // ---------- Support Reports & Screenshot Uploads ----------
  let supportAttachments = [];

  function openSupportLightbox(att) {
    const dlg = $('#support-lightbox');
    const img = $('#support-lightbox-img');
    const title = $('#support-lightbox-title');
    if (!dlg || !img || !att?.dataUrl) return;
    img.src = att.dataUrl;
    img.alt = att.name || 'Screenshot';
    if (title) title.textContent = att.name || 'Screenshot';
    dlg.showModal();
  }

  $('#support-lightbox-close')?.addEventListener('click', () => $('#support-lightbox')?.close());
  $('#support-lightbox')?.addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) ev.currentTarget.close();
  });

  function compressImageToDataUrl(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxW = 1400;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const out = canvas.toDataURL('image/jpeg', 0.82);
          resolve({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', type: 'image/jpeg', dataUrl: out });
        };
        img.onerror = () => resolve(null);
        img.src = String(reader.result || '');
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  function renderSupportPreviews() {
    const label = $('#support-files-label');
    if (label) {
      if (!supportAttachments.length) {
        label.textContent = t('sup_no_files');
      } else if (supportAttachments.length === 1) {
        label.textContent = t('sup_files_count_1');
      } else {
        label.textContent = t('sup_files_count_n', { n: supportAttachments.length });
      }
    }
    const box = $('#support-previews');
    if (!box) return;
    clear(box);
    supportAttachments.forEach((att, idx) => {
      const wrap = el('div', { class: 'sup-thumb' });
      const img = el('img', { src: att.dataUrl, alt: att.name });
      img.addEventListener('click', () => openSupportLightbox(att));
      const rm = el('button', { type: 'button', 'aria-label': 'Remove' }, '×');
      rm.addEventListener('click', () => {
        supportAttachments.splice(idx, 1);
        renderSupportPreviews();
      });
      wrap.append(img, rm);
      box.appendChild(wrap);
    });
  }

  const supportFilesInput = $('#support-files');
  if (supportFilesInput) {
    supportFilesInput.addEventListener('change', async () => {
      const files = Array.from(supportFilesInput.files || []).filter((f) => f.type.startsWith('image/'));
      for (const f of files) {
        if (supportAttachments.length >= 3) break;
        const compressed = await compressImageToDataUrl(f);
        if (compressed) supportAttachments.push(compressed);
      }
      supportFilesInput.value = '';
      renderSupportPreviews();
    });
  }

  async function loadAuditLogs() {
    if (!isAdminRole()) return;
    const tbody = $('#audit-log-body');
    if (!tbody) return;
    const role = $('#audit-role-filter')?.value || '';
    const search = $('#audit-search-input')?.value?.trim() || '';
    const qs = new URLSearchParams();
    if (role) qs.set('role', role);
    if (search) qs.set('search', search);
    const { res, data } = await api(`/api/crm/audit-logs${qs.toString() ? `?${qs}` : ''}`);
    clear(tbody);
    if (!res.ok || !data?.ok || !Array.isArray(data.logs) || !data.logs.length) {
      const tr = el('tr');
      const td = el('td', { colspan: '4', class: 'muted', 'data-i18n': 'audit_empty' }, t('audit_empty'));
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const row of data.logs) {
      const tr = el('tr');
      const roleTag = row.actor_role === 'system' ? say('Sistema', 'System')
        : row.actor_role === 'rep' ? say('Vendedor', 'Rep') : say('Dueño', 'Owner');
      const actorTd = el('td');
      actorTd.append(
        el('span', { class: `badge ${row.actor_role === 'rep' ? 'off-shift' : 'on-shift'}` }, roleTag),
        document.createTextNode(` ${row.actor_name || ''}`)
      );
      tr.append(
        el('td', { class: 'muted' }, formatPtAndUtc(row.created_at)),
        actorTd,
        el('td', {}, row.action || ''),
        el('td', {}, row.summary || '')
      );
      tbody.appendChild(tr);
    }
  }

  $('#audit-role-filter')?.addEventListener('change', loadAuditLogs);
  $('#audit-search-input')?.addEventListener('input', loadAuditLogs);
  $('#audit-refresh-btn')?.addEventListener('click', loadAuditLogs);

  async function loadSupport() {
    const list = $('#support-list');
    if (!list) return;
    const { data } = await api('/api/crm/support');
    if (!data?.ok) return;
    const dest = $('#support-dest-label');
    if (dest) dest.textContent = t('support_sub');
    clear(list);
    const tickets = data.tickets || [];
    if (!tickets.length) {
      list.appendChild(el('p', { class: 'muted' }, t('sup_empty')));
      return;
    }
    for (const tk of tickets) {
      const card = el('div', { class: `sup-ticket${tk.status === 'resolved' ? ' resolved' : ''}` });
      const head = el('div', { class: 'sup-ticket-head' });
      const left = el('div');
      left.append(
        el('strong', {}, tk.subject),
        el('div', { class: 'muted' }, `${tk.reporter_name || tk.reporter_username || 'User'} · ${fmtCaTime(tk.created_at)}`)
      );
      const meta = el('div', { class: 'sup-ticket-meta' });
      meta.append(
        el('span', { class: `badge${tk.priority === 'urgent' ? ' urgent' : ''}` }, t(`sup_pri_${tk.priority}`) || tk.priority),
        el('span', { class: 'badge' }, t(`sup_cat_${tk.category}`) || tk.category),
        el('span', { class: `badge${tk.email_sent ? ' resolved' : ''}` }, tk.email_sent ? t('sup_email_sent') : t('sup_email_pending'))
      );
      const toggleBtn = el('button', { type: 'button', class: 'btn ghost small' }, tk.status === 'resolved' ? t('sup_reopen') : t('sup_resolve'));
      toggleBtn.addEventListener('click', async () => {
        const nextStatus = tk.status === 'resolved' ? 'open' : 'resolved';
        if (!window.confirm(say(`¿Confirmas marcar el reporte "${tk.subject}" como ${nextStatus === 'resolved' ? 'resuelto' : 'abierto'}?`, `Mark report "${tk.subject}" as ${nextStatus}?`))) return;
        await api(`/api/crm/support/${tk.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
        await loadSupport();
      });
      if (isAdminRole()) meta.appendChild(toggleBtn);
      head.append(left, meta);
      card.append(head, el('div', { class: 'sup-ticket-body' }, tk.message));
      if (Array.isArray(tk.attachments) && tk.attachments.length) {
        const thumbs = el('div', { class: 'sup-previews' });
        for (const att of tk.attachments) {
          if (att.dataUrl) {
            const wrap = el('div', { class: 'sup-thumb' });
            const img = el('img', { src: att.dataUrl, alt: att.name || 'Screenshot' });
            img.addEventListener('click', () => openSupportLightbox(att));
            wrap.appendChild(img);
            thumbs.appendChild(wrap);
          } else {
            thumbs.appendChild(
              el('span', { class: 'badge' }, `📎 ${att.name || 'Attachment'} (${say('solo por correo', 'email only')})`)
            );
          }
        }
        card.appendChild(thumbs);
      }
      list.appendChild(card);
    }
  }

  const supportForm = $('#support-form');
  if (supportForm) {
    supportForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!window.confirm(say('¿Confirmas enviar este reporte de soporte?', 'Confirm sending this support report?'))) return;
      const btn = $('#support-submit-btn');
      const status = $('#support-status');
      btn.disabled = true;
      status.textContent = t('sup_sending');
      try {
        const fd = new FormData(supportForm);
        const { res, data } = await api('/api/crm/support', {
          method: 'POST',
          body: JSON.stringify({
            subject: fd.get('subject'),
            category: fd.get('category'),
            priority: fd.get('priority'),
            message: fd.get('message'),
            attachments: supportAttachments,
          }),
        });
        if (!res.ok || !data?.ok) {
          status.textContent = data?.error || t('save_failed');
          return;
        }
        supportForm.reset();
        supportAttachments = [];
        renderSupportPreviews();
        status.textContent = data.emailSent
          ? t('sup_sent_email', { email: data.supportEmail })
          : data.supportEmail
            ? t('sup_saved_only', { email: data.supportEmail })
            : say('Reporte guardado en el panel de soporte.', 'Report saved in the support panel.');
        await loadSupport();
      } catch {
        status.textContent = t('save_failed');
      } finally {
        btn.disabled = false;
      }
    });
  }

  function initIndieLife() {
    const avatar = $('#crm-swifty-avatar');
    if (!avatar || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const bodyEl = avatar.querySelector('.sm-body');
    const faceEl = avatar.querySelector('.sm-face');
    const pupils = Array.from(avatar.querySelectorAll('.sm-pupil'));
    const shadowEl = avatar.querySelector('.sm-shadow');
    const inputEl = $('#copilot-input');
    if (!bodyEl || !faceEl) return;

    let tx = 0, ty = 0;
    let cx = 0, cy = 0;
    let rafId = 0;
    let typingFocus = false;

    const tick = () => {
      cx += (tx - cx) * 0.14;
      cy += (ty - cy) * 0.14;
      const bodyX = cx * 3.5;
      const bodyY = cy * 2.5;
      const tilt = cx * 7;
      bodyEl.style.transform = `translate(${bodyX.toFixed(2)}px, ${bodyY.toFixed(2)}px) rotate(${tilt.toFixed(2)}deg)`;
      faceEl.style.transform = `translate(${(cx * 3.2).toFixed(2)}px, ${(cy * 2.2).toFixed(2)}px)`;
      for (const p of pupils) {
        p.style.transform = `translate(${(cx * 2.4).toFixed(2)}px, ${(cy * 1.9).toFixed(2)}px)`;
      }
      if (shadowEl) {
        shadowEl.style.transform = `translateX(${(-cx * 3).toFixed(2)}px)`;
      }
      if (Math.abs(tx - cx) > 0.005 || Math.abs(ty - cy) > 0.005) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    const schedule = () => {
      if (!rafId) rafId = requestAnimationFrame(tick);
    };

    document.addEventListener('pointermove', (ev) => {
      if (typingFocus || state.activeTab !== 'agent') return;
      const r = avatar.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const mx = r.left + r.width / 2;
      const my = r.top + r.height / 2;
      const dx = ev.clientX - mx;
      const dy = ev.clientY - my;
      const dist = Math.hypot(dx, dy) || 1;
      const strength = Math.min(1, dist / 220);
      tx = (dx / dist) * strength;
      ty = (dy / dist) * strength;
      schedule();
    }, { passive: true });

    document.addEventListener('pointerleave', () => {
      if (typingFocus) return;
      tx = 0;
      ty = 0;
      schedule();
    });

    if (inputEl) {
      inputEl.addEventListener('focus', () => {
        typingFocus = true;
        avatar.classList.add('is-listening');
        tx = 0;
        ty = 0.85;
        schedule();
      });
      inputEl.addEventListener('input', () => {
        const len = inputEl.value.length;
        tx = Math.max(-0.55, Math.min(0.55, (len % 30 - 15) / 28));
        ty = 0.85;
        schedule();
      });
      inputEl.addEventListener('blur', () => {
        typingFocus = false;
        avatar.classList.remove('is-listening');
        tx = 0;
        ty = 0;
        schedule();
      });
    }

    avatar.addEventListener('click', () => {
      avatar.classList.remove('is-hop');
      void avatar.offsetWidth;
      avatar.classList.add('is-hop');
      setTimeout(() => avatar.classList.remove('is-hop'), 600);
    });
  }

  initIndieLife();
  checkAuth();
})();
