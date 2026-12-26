// Both sales views render the stored server proposal, never a model-provided URL.
window.renderIndieTurn = function (bubble, message, options) {
  const { es, api, refresh, repId, actorId, panel = false } = options;
  const say = (a, b) => (es ? a : b);
  const { proposal, draft, mode, id } = message;
  const wrap = document.createElement('div');
  wrap.className = panel ? 'rp-draft-actions' : 'draft-actions';
  const line = (text, badge = false) => {
    const p = document.createElement('div');
    if (badge) p.className = panel ? 'rp-action-badge' : 'action-badge';
    p.textContent = text;
    bubble.append(p);
  };
  const button = (text, action) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = panel ? 'rp-draft-btn' : 'draft-btn';
    btn.textContent = text;
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const group = wrap.querySelectorAll('button');
      group.forEach((b) => (b.disabled = true));
      try {
        await action(btn);
      } catch {
        line(
          say(
            'La operación no se pudo verificar. Actualiza el panel.',
            'Could not verify this operation. Refresh the desk.',
          ),
        );
      } finally {
        group.forEach((b) => (b.disabled = false));
      }
    });
    wrap.append(btn);
  };
  if (mode === 'quota_fallback' || mode === 'local')
    line(
      mode === 'local'
        ? say('Resumen local', 'Local summary')
        : say('IA sin cuota disponible. Resumen local.', 'AI quota unavailable. Local summary.'),
      true,
    );
  if (proposal) {
    const labels = {
      new: 'Nuevo',
      contacted: 'Contactado',
      qualified: 'Calificado',
      proposal: 'Propuesta',
      won: 'Ganado',
      lost: 'Perdido',
      hot: 'Alta',
      warm: 'Media',
      cold: 'Baja',
    };
    const label = (k) => (es ? labels[k] || k : k);
    for (const a of proposal.actions) {
      const info = [
        a.lead_name,
        a.status && label(a.status),
        a.priority && say('Prioridad ', 'Priority ') + label(a.priority),
        a.title && say('Tarea · ', 'Task · ') + a.title,
        a.due_date,
        a.body && say('Nota · ', 'Note · ') + a.body,
      ].filter(Boolean);
      line((proposal.state === 'confirmed' ? '✓ ' : '') + info.join(' · '), proposal.state === 'confirmed');
    }
    if (proposal.state === 'pending') {
      if (Date.now() > proposal.expires) line(say('Propuesta vencida.', 'Proposal expired.'));
      else if (proposal.actorId !== actorId)
        line(say('Pendiente de quien solicitó el cambio.', 'Awaiting the requester.'));
      else
        for (const [key, text] of [
          ['confirm', say('Confirmar', 'Confirm')],
          ['cancel', say('Cancelar', 'Cancel')],
        ]) {
          button(text, async () => {
            const { data } = await api('/proposals/' + encodeURIComponent(id), {
              method: 'POST',
              body: JSON.stringify({ decision: key }),
            });
            if (!data?.ok) throw Error();
            wrap.replaceChildren();
            await refresh();
          });
        }
    }
  }
  if (draft?.lead_id && draft.body) {
    if (!message.body.includes(draft.body)) line(draft.body);
    const open = async (type) => {
      const { data } = await api('/leads/' + encodeURIComponent(draft.lead_id));
      const lead = data?.lead;
      if (!bubble.isConnected || !lead || lead.id !== draft.lead_id || lead.owner_rep_id !== repId)
        throw Error();
      const email = type === 'email';
      const dest = email ? lead.email : String(lead.phone || '').replace(/[^+\d]/g, '');
      if (!dest) return line(say('Falta el dato de contacto.', 'Contact details missing.'));
      if (!confirm([lead.name, dest, draft.subject || '', draft.body].filter(Boolean).join('\n\n'))) return;
      const uri =
        (email
          ? 'mailto:' + encodeURIComponent(dest) + '?subject=' + encodeURIComponent(draft.subject || '') + '&'
          : 'sms:' + dest + '?') +
        'body=' +
        encodeURIComponent(draft.body);
      if (!panel)
        void api('/leads/' + encodeURIComponent(lead.id) + '/outreach', {
          method: 'POST',
          body: JSON.stringify({ channel: type }),
        });
      location.href = uri;
    };
    button(say('Abrir correo', 'Open email'), () => open('email'));
    button(say('Abrir SMS', 'Open SMS'), () => open('sms'));
    button(say('Copiar texto', 'Copy text'), async (btn) => {
      await navigator.clipboard.writeText(draft.body);
      btn.textContent = say('Copiado', 'Copied');
    });
  }
  if (wrap.childElementCount) bubble.append(wrap);
};
