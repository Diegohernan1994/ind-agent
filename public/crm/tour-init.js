/**
 * Guided Onboarding Tour for IND AI Desk (/crm/)
 * Loaded externally to satisfy strict CSP (script-src 'self').
 */
(() => {
  const TOUR_ID = 'ind_crm_owner_v1';

  const STEPS = [
    {
      selector: '[data-tab="agent"]',
      titleEs: 'Tu copiloto ejecutivo: IND Agent',
      titleEn: 'Your Executive Copilot: IND Agent',
      bodyEs: 'Pregúntale en lenguaje natural por tus leads, vendedores o métricas. También recuerda tus reglas y aprende de toda la operación.',
      bodyEn: 'Ask in plain language about leads, reps, or metrics. It also remembers your company rules and learns across all chats.',
    },
    {
      selector: '[data-tab="rep-panels"]',
      titleEs: 'Vendedores (Equipo)',
      titleEn: 'Sales Team Panels',
      bodyEs: 'Supervisa a tus 4 vendedores reales: mira cuándo se les envió cada lead, sus llamadas, avances, notas, accesos y su chat personal con Indie.',
      bodyEn: 'Supervise your 4 real sales reps: see routed leads, calls, progress notes, logins, and each rep’s personal Indie AI chat.',
    },
    {
      selector: '[data-tab="conversations"]',
      titleEs: 'Conversaciones IA',
      titleEn: 'AI Conversations',
      bodyEs: 'Revisa todas las charlas del asistente web separadas en Logueadas (clientes con cuenta) y No logueadas (visitantes).',
      bodyEn: 'Inspect every website Indie chat separated into Logged-in users and Guest visitors.',
    },
    {
      selector: '[data-tab="leads"]',
      titleEs: 'Leads y Contactos',
      titleEn: 'Leads & Contacts',
      bodyEs: 'Busca, filtra, exporta y abre el detalle completo de cada prospecto que llegó desde el formulario o desde Indie.',
      bodyEn: 'Search, filter, export, and open full details for every prospect from your form or Indie chat.',
    },
    {
      selector: '[data-tab="pipeline"]',
      titleEs: 'Pipeline Kanban',
      titleEn: 'Pipeline Kanban',
      bodyEs: 'Visualiza el avance de tus oportunidades por etapa (Nuevo, Contactado, Calificado, Propuesta, Ganado, Perdido).',
      bodyEn: 'Track deals visually across every stage from New through Won or Lost.',
    },
    {
      selector: '[data-tab="web-analytics"]',
      titleEs: 'Analíticas Web y CRM',
      titleEn: 'Web & CRM Analytics',
      bodyEs: 'Mide visitas, origen del tráfico, campañas UTM, tasa de conversión y rendimiento del equipo en tiempo real.',
      bodyEn: 'Monitor site visits, traffic sources, UTM campaigns, conversion funnel, and team performance live.',
    },
    {
      selector: '#crm-tour-btn',
      titleEs: '¿Quieres repetir esta guía?',
      titleEn: 'Need a quick refresher?',
      bodyEs: 'Haz clic en «? Guía» cuando quieras para volver a ver este recorrido paso a paso.',
      bodyEn: 'Click "? Tour" anytime to replay this step-by-step walkthrough.',
    },
  ];

  function getLang() {
    try {
      return window.SwiftI18n?.getLang?.() === 'en' ? 'en' : 'es';
    } catch {
      return 'es';
    }
  }

  function syncBtnLabel() {
    const lbl = document.getElementById('crm-tour-label');
    if (lbl) lbl.textContent = getLang() === 'en' ? 'Tour' : 'Guía';
  }

  function launch(force = false) {
    if (!window.INDTour) return;
    window.INDTour.start(TOUR_ID, { steps: STEPS, lang: getLang(), force });
  }

  document.addEventListener('DOMContentLoaded', () => {
    syncBtnLabel();
    const btn = document.getElementById('crm-tour-btn');
    if (btn) btn.addEventListener('click', () => launch(true));
    window.addEventListener('swift-crm-lang-change', syncBtnLabel);

    // Auto-launch once when CRM app shell becomes visible
    const appView = document.getElementById('app-view');
    if (!appView) return;
    let tried = false;
    const maybeStart = () => {
      if (tried || appView.hidden) return;
      tried = true;
      setTimeout(() => launch(false), 650);
    };
    maybeStart();
    const obs = new MutationObserver(maybeStart);
    obs.observe(appView, { attributes: true, attributeFilter: ['hidden'] });
  });
})();
