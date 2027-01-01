-- IND Construction AI Desk Schema for Cloudflare D1 (SQLite)
-- Run once in Cloudflare Dashboard -> D1 -> ind-crm-db -> Console

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  webhook_secret TEXT NOT NULL,
  analytics_secret TEXT NOT NULL,
  daily_ai_limit INTEGER NOT NULL DEFAULT 250,
  daily_token_limit INTEGER NOT NULL DEFAULT 300000,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('superadmin', 'tenant_admin', 'agent')),
  rep_id TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  interest TEXT NOT NULL DEFAULT 'Discovery Call',
  source TEXT NOT NULL DEFAULT 'contact_form',
  status TEXT NOT NULL DEFAULT 'new',
  priority TEXT NOT NULL DEFAULT 'warm',
  deal_value REAL NOT NULL DEFAULT 0,
  assigned_to TEXT NOT NULL DEFAULT '',
  owner_rep_id TEXT NOT NULL DEFAULT '',
  handoff_id TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  ai_summary TEXT NOT NULL DEFAULT '',
  ai_qualification_json TEXT NOT NULL DEFAULT '{}',
  page_url TEXT NOT NULL DEFAULT '',
  page_title TEXT NOT NULL DEFAULT '',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  utm_term TEXT NOT NULL DEFAULT '',
  client_ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  submission_date_time TEXT NOT NULL DEFAULT '',
  first_contacted_at TEXT NOT NULL DEFAULT '',
  sms_consent INTEGER NOT NULL DEFAULT 0,
  sms_consent_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_created ON leads(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_status ON leads(tenant_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ind_handoff ON leads(tenant_id, handoff_id) WHERE handoff_id <> '';
CREATE INDEX IF NOT EXISTS idx_ind_owner ON leads(tenant_id, owner_rep_id, created_at);

CREATE TABLE IF NOT EXISTS lead_notes (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_lead ON lead_notes(lead_id, created_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  due_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  assignee TEXT NOT NULL DEFAULT '',
  owner_rep_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_tenant ON tasks(tenant_id, status, due_date);

CREATE INDEX IF NOT EXISTS idx_ind_tasks ON tasks(tenant_id, owner_rep_id, status);

CREATE TABLE IF NOT EXISTS site_visits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  visitor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  page_url TEXT NOT NULL,
  page_path TEXT NOT NULL,
  page_title TEXT NOT NULL DEFAULT '',
  referrer TEXT NOT NULL DEFAULT '',
  referrer_domain TEXT NOT NULL DEFAULT 'Direct',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  dwell_seconds INTEGER NOT NULL DEFAULT 0,
  scroll_depth INTEGER NOT NULL DEFAULT 0,
  event_name TEXT NOT NULL DEFAULT 'pageview',
  cta_label TEXT NOT NULL DEFAULT '',
  device_type TEXT NOT NULL DEFAULT 'desktop',
  browser TEXT NOT NULL DEFAULT 'Other',
  os TEXT NOT NULL DEFAULT 'Other',
  screen_res TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_tenant_created ON site_visits(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_visits_tenant_session ON site_visits(tenant_id, session_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  endpoint_type TEXT NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 200,
  source_ip TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, event_id)
);

CREATE TABLE IF NOT EXISTS ai_usage (
  usage_date TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  calls_count INTEGER NOT NULL DEFAULT 0,
  tokens_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (usage_date, tenant_id)
);

CREATE TABLE IF NOT EXISTS sales_reps (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  shift TEXT NOT NULL CHECK(shift IN ('morning', 'afternoon')),
  shift_start INTEGER NOT NULL DEFAULT 8,
  shift_end INTEGER NOT NULL DEFAULT 14,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_reps_tenant ON sales_reps(tenant_id, shift);

CREATE TABLE IF NOT EXISTS lead_call_clicks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  rep_id TEXT NOT NULL DEFAULT '',
  rep_name TEXT NOT NULL DEFAULT '',
  rep_phone TEXT NOT NULL DEFAULT '',
  lead_phone TEXT NOT NULL DEFAULT '',
  clicked_by TEXT NOT NULL DEFAULT '',
  clicked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_call_clicks_lead ON lead_call_clicks(tenant_id, lead_id, clicked_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_clicks_time ON lead_call_clicks(tenant_id, clicked_at DESC);

CREATE TABLE IF NOT EXISTS rep_agent_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rep_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  body TEXT NOT NULL,
  author_username TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  details TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rep_msg_tenant_rep ON rep_agent_messages(tenant_id, rep_id, created_at ASC);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL DEFAULT '',
  reporter_name TEXT NOT NULL DEFAULT '',
  reporter_username TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'bug',
  priority TEXT NOT NULL DEFAULT 'normal',
  message TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  email_sent INTEGER NOT NULL DEFAULT 0,
  email_error TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_support_tenant_created ON support_tickets(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_memories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK(scope_type IN ('client', 'rep', 'admin')),
  scope_id TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT 'private',
  category TEXT NOT NULL DEFAULT 'insight',
  fact TEXT NOT NULL,
  confidence INTEGER NOT NULL DEFAULT 80,
  source TEXT NOT NULL DEFAULT 'chat',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_mem_scope ON ai_memories(tenant_id, scope_type, scope_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS client_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  city TEXT DEFAULT '',
  password_hash TEXT NOT NULL,
  lead_id TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, email)
);

CREATE TABLE IF NOT EXISTS client_sessions (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS client_chat_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_client_chat_acct ON client_chat_messages(account_id, archived, created_at);

CREATE TABLE IF NOT EXISTS guest_chat_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  page_url TEXT DEFAULT '',
  lang TEXT DEFAULT 'es',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guest_chat_sess ON guest_chat_messages(tenant_id, session_key, created_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('client', 'staff')),
  subject_id TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pwd_reset_subject ON password_reset_tokens(subject_type, subject_id, used, expires_at);
