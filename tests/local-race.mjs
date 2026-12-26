import assert from 'node:assert/strict';
import * as crm from '../functions/api/_crm_db.js';
export async function selectionChecks(t, { page, db, tid, ada, ana, origin, goto, click }) {
  await t.test('La respuesta tardía de una ficha no cambia el destino de la nota', async () => {
    await goto('/vendedor/ethan/');
    const release = Promise.withResolvers();
    const pending = page.waitForRequest((r) => r.url().endsWith('/' + ada.id));
    await page.route(
      origin + '/api/rep-desk/ethan/leads/' + ada.id,
      async (route) => {
        const response = await route.fetch();

        await release.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await click('[data-tab="leads"]');
    await click('#leads-tbody td:has-text("Ada Prueba")');
    await pending;
    const delayed = page.waitForResponse((r) => r.url().endsWith('/' + ada.id));
    try {
      await click('#leads-tbody td:has-text("Ana Ruiz")');
      await page.waitForSelector('#dr-status');
    } finally {
      release.resolve();
    }
    await (await delayed).finished();
    await page.fill('#dr-note-body', 'Nota para Ana');
    assert.equal(await page.locator('#dr-name').textContent(), ana.name);
    const write = page.waitForResponse((r) => r.url().endsWith('/notes'));
    await click('#dr-note-form button[type="submit"]');
    assert.equal((await write).status(), 201);
    assert.equal((await crm.getLead(db, tid, ada.id)).notes.length, 0);
    assert.equal((await crm.getLead(db, tid, ana.id)).notes[0].body, 'Nota para Ana');
  });
}
