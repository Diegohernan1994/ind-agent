import assert from 'node:assert/strict';
import * as crm from '../functions/api/_crm_db.js';
import { dispatch } from './site.mjs';
export async function proposalChecks(t, { page, db, tid, ana, origin, goto, click }) {
  await t.test('La confirmación conserva la etapa y el borrador al recargar', async (sub) => {
    const mock = {
      reply: 'Revisar prioridad',
      actions: [{ type: 'update_lead_stage', lead_id: ana.id, priority: 'hot' }],
      draft: {
        channel: 'email',
        lead_id: ana.id,
        body: 'Hola Ana, revisamos los planos?',
        subject: 'Planos',
      },
    };
    sub.mock.method(globalThis, 'fetch', async (url) => {
      assert.ok(String(url).endsWith('/chat/completions'));
      return Response.json({ choices: [{ message: { content: JSON.stringify(mock) } }] });
    });
    await page.route(
      origin + '/api/rep-desk/ethan/chat',
      async (route) => {
        const req = route.request();
        const response = await dispatch(
          new Request(req.url(), { headers: req.headers(), method: req.method(), body: req.postData() }),
          { DB: db, OPENAI_API_KEY: 'mock' },
        );
        await route.fulfill({ status: response.status, json: await response.json() });
      },
      { times: 1 },
    );
    await goto('/vendedor/ethan/');
    await page.fill('#chat-input', 'Prioriza a Ana Ruiz y prepara un correo');
    await click('#chat-send');
    await page.waitForSelector('.draft-btn');
    assert.equal((await crm.getLead(db, tid, ana.id)).priority, 'warm');
    await click('.draft-btn');
    await page.waitForSelector('.action-badge');
    const saved = await crm.getLead(db, tid, ana.id);
    assert.equal(saved.status, 'qualified');
    assert.equal(saved.priority, 'hot');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.locator('.draft-btn').count(), 3);
    assert.match(await page.locator('.action-badge').first().innerText(), /Prioridad Alta/);
  });
}
