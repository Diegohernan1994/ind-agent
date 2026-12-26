import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { countLeads } from '../functions/api/_crm_db.js';

// Only mount the compiled mascot and its own styles. Keep the marketing site out of the test.
export async function mascotChecks(t, { page, db, tid, origin, goto, click, output }) {
  const raw = await readFile(join(output, 'index.html'), 'utf8');
  const first = raw.indexOf('<div class="swift-ai-root"');
  const last = raw.indexOf('</style>', raw.indexOf('id="askb-note"'));
  assert.ok(first > 0 && last > first);
  const html =
    '<!doctype html><html lang="es"><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1">' +
    raw.match(/<link[^>]*_astro[^>]*>/)[0] +
    '<body>' +
    raw.slice(first, last + 8) +
    '</body></html>';
  await page.route(origin + '/mascota/', (r) => r.fulfill({ contentType: 'text/html', body: html }));
  await t.test('El visitante puede detener una respuesta, entregar la consulta y reiniciar', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await goto('/mascota/');
    await click('#swift-ai-toggle');
    const path = origin + '/api/ai-chat';
    const release = Promise.withResolvers();
    await page.route(
      path,
      async (route) => {
        await release.promise;
        await route.fulfill({ json: { ok: true, reply: 'Respuesta tardía' } }).catch(() => {});
      },
      { times: 1 },
    );
    const ask = async (question) => {
      await page.fill('#swift-ai-input', question);
      await click('#askb-send-btn');
    };
    const sending = page.waitForRequest(path);
    await ask('Qué tipos de proyectos hacen');
    await sending;
    try {
      await click('#askb-stop-btn');
    } finally {
      release.resolve();
    }
    assert.equal(await page.locator('.askb__dots').count(), 0);
    assert.equal(await page.locator('#askb-stop-btn').isVisible(), false);
    await page.route(
      path,
      (route) =>
        route.fulfill({ json: { ok: true, reply: 'Podemos planificar la cocina.', showHandoff: true } }),
      { times: 1 },
    );
    await ask('Quiero remodelar mi cocina');
    await page.waitForSelector('#swift-ai-handoff');
    await page.fill('#swift-ai-handoff [name="name"]', 'Consulta Demo');
    await page.fill('#swift-ai-handoff [name="email"]', 'consulta@example.test');
    const write = page.waitForResponse(path);
    await click('.handoff-submit');
    assert.equal((await write).status(), 201);
    assert.equal(await countLeads(db, tid, { search: 'consulta@example.test' }), 1);
    assert.doesNotMatch(await page.locator('#swift-ai-panel').innerText(), /Respuesta tardía/);
    await click('#ind-chat-reset-btn');
    await page.waitForSelector('#swift-ai-handoff', { state: 'hidden' });
  });
}
