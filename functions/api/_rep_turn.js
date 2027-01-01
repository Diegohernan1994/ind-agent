import { askRepIndieAgent } from './_crm_copilot.js';
import { addRepPanelMessage, listRepPanelMessages, ensureAuditLogTable } from './_crm_db.js';
import { generateToken, sanitizeText } from './_crm_security.js';

// Only the server-issued message ID is accepted for confirmation. Never take
// the operation, target or recipient from a confirmation request.
export async function startRepTurn(db, env, tid, rep, question, lang, author, actorId) {
  const user = await addRepPanelMessage(db, tid, rep.id, 'user', question, author);
  // Keep the question and its history in the same active conversation across transfers and resets.
  const active = await listRepPanelMessages(db, tid, rep.id, 21);
  const position = active.findIndex((message) => message.id === user.id);
  if (position < 0) return null;
  const history = active.slice(0, position);
  const ai = await askRepIndieAgent(db, env, tid, rep, question, history, lang);
  const proposal = ai.actions?.length
    ? {
        actions: ai.actions,
        state: 'pending',
        expires: Date.now() + 15 * 60 * 1000,
        actorId,
        lang,
      }
    : null;
  const draft = ai.draft && {
    lead_id: ai.draft.lead_id,
    channel: ai.draft.channel,
    body: ai.draft.body,
    subject: ai.draft.subject,
  };
  const details = { proposal, draft, mode: ai.mode };
  const reply = ai.reply.replace(/\*\*([^*]+)\*\*/g, '$1');
  const message = await addRepPanelMessage(db, tid, rep.id, 'assistant', reply, 'indie', details, user.id);
  if (!message) return null;
  return {
    ok: true,
    mode: ai.mode,
    user_message: user,
    assistant_message: message,
    proposal,
    draft: ai.draft || null,
    learned_memories: ai.learned_memories || [],
    executed_actions: [],
  };
}

export async function decideRepTurn(db, tid, rep, id, actorId, author, decision, actorRole = 'rep') {
  if (!['confirm', 'cancel'].includes(decision)) return null;
  const read = () =>
    db
      .prepare(
        `SELECT details,body FROM rep_agent_messages
      WHERE id=? AND tenant_id=? AND rep_id=? AND role='assistant' AND archived=0`,
      )
      .bind(id, tid, rep.id)
      .first();
  const row = await read();
  const details = JSON.parse(row?.details || '{}');
  const p = details.proposal;
  if (!p || p.actorId !== actorId) return null;
  if (p.state !== 'pending') return { ok: true, state: p.state, reply: row.body };
  const confirm = decision === 'confirm';
  if (confirm && p.expires < Date.now()) return null;
  const targets = [...new Set(p.actions.map((a) => a.lead_id).filter(Boolean))];
  const args = [id, tid, rep.id, row.details, tid, rep.id];
  let guard = `EXISTS (SELECT 1 FROM rep_agent_messages WHERE id=? AND tenant_id=? AND rep_id=? AND archived=0 AND details=?)
    AND EXISTS (SELECT 1 FROM sales_reps WHERE tenant_id=? AND id=? AND active=1)`;
  if (confirm)
    for (const leadId of targets) {
      guard += ' AND EXISTS (SELECT 1 FROM leads WHERE id=? AND tenant_id=? AND owner_rep_id=?)';
      args.push(leadId, tid, rep.id);
    }
  const now = new Date().toISOString();
  const statements = [];
  if (confirm) await ensureAuditLogTable(db);
  // All statements share the same predicate in one D1 transaction. Changing
  // details last consumes the proposal exactly once, even on concurrent retries.
  if (confirm)
    for (const a of p.actions) {
      let targetId = a.lead_id;
      let action, summary, targetType = 'lead';
      if (a.type === 'update_lead_stage') {
        action = 'lead.update';
        summary = `${a.lead_name}: ${a.status ? 'stage → '+a.status : ''}${a.priority ? ' priority → '+a.priority : ''}`;
        statements.push(
          db
            .prepare(
              `UPDATE leads SET
        first_contacted_at=CASE WHEN ?<>'' AND ?<>'new' AND COALESCE(first_contacted_at,'')='' THEN ? ELSE first_contacted_at END,
        status=COALESCE(?,status),priority=COALESCE(?,priority),updated_at=?
        WHERE id=? AND tenant_id=? AND owner_rep_id=? AND ${guard}`,
            )
            .bind(
              a.status || '',
              a.status || '',
              now,
              a.status || null,
              a.priority || null,
              now,
              a.lead_id,
              tid,
              rep.id,
              ...args,
            ),
        );
      } else if (a.type === 'add_lead_note') {
        action = 'lead.note';
        summary = `${a.lead_name}: ${a.body}`;
        statements.push(
          db
            .prepare(
              `INSERT INTO lead_notes(id,lead_id,author,body,created_at)
        SELECT ?,?,?,?,? WHERE ${guard}`,
            )
            .bind(generateToken(10), a.lead_id, sanitizeText(author + ' · Indie', 80), a.body, now, ...args),
        );
        statements.push(
          db
            .prepare(`UPDATE leads SET updated_at=? WHERE id=? AND tenant_id=? AND ${guard}`)
            .bind(now, a.lead_id, tid, ...args),
        );
      } else if (a.type === 'create_task') {
        targetId = generateToken(10);
        targetType = 'task';
        action = 'task.create';
        summary = `${a.lead_name || rep.name}: ${a.title} (${a.due_date || 'unscheduled'})`;
        statements.push(
          db
            .prepare(
              `INSERT INTO tasks(id,tenant_id,lead_id,title,due_date,status,assignee,owner_rep_id,created_at)
        SELECT ?,?,?,?,?,'open',name,id,? FROM sales_reps WHERE tenant_id=? AND id=? AND ${guard}`,
            )
            .bind(targetId, tid, a.lead_id, a.title, a.due_date, now, tid, rep.id, ...args),
        );
      } else return null;
      // The same guard and transaction protect both the action and its audit
      // entry. Repeated confirmation and cancellation cannot duplicate entries.
      statements.push(db.prepare(`INSERT INTO crm_audit_logs
        (id,tenant_id,actor_role,actor_name,actor_id,action,target_type,target_id,summary,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${guard}`)
        .bind(generateToken(10),tid,actorRole === 'owner' ? 'owner' : 'rep',sanitizeText(author,120),actorId,
          action,targetType,targetId,sanitizeText(`[Indie proposal ${id}] ${summary}`,500),now,...args));
    }
  p.state = confirm ? 'confirmed' : 'cancelled';
  p.reviewedBy = author;
  p.reviewedAt = now;
  const reply =
    p.lang === 'en'
      ? confirm
        ? 'Changes saved.'
        : 'Cancelled. No changes were made.'
      : confirm
        ? 'Cambios guardados.'
        : 'Cancelado. No se guardaron cambios.';
  statements.push(
    db
      .prepare(
        `UPDATE rep_agent_messages SET body=?,details=?
    WHERE id=? AND tenant_id=? AND rep_id=? AND ${guard}`,
      )
      .bind(reply, JSON.stringify(details), id, tid, rep.id, ...args),
  );
  const results = await db.batch(statements);
  if (!results.at(-1).meta?.changes) return null;
  return { ok: true, state: p.state, reply, executed_actions: confirm ? p.actions : [] };
}
