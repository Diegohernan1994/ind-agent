import assert from 'node:assert/strict';
import { saveMemory, listMemoriesForRep } from '../functions/api/_ai_memory.js';
import { addRepPanelMessage, clearRepPanelMessages } from '../functions/api/_crm_db.js';
export async function adminChecks(t, { page, goto, click, db, tid, a }) {
  await t.test('La memoria de administración requiere publicación', async () => {
    await saveMemory(db, tid, { scope_type: 'admin', fact: 'Regla interna de prueba', source: 'admin_chat' });
    await addRepPanelMessage(db, tid, a.id, 'user', 'Ensayo archivado');
    await clearRepPanelMessages(db, tid, a.id);
    await goto('/crm/');
    await click('[data-tab="rep-panels"]');
    await click('#review-memories');
    assert.equal(await page.locator('#review-list select').inputValue(), 'private');
    const updated = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().includes('/memories/'),
    );
    await page.locator('#review-list select').selectOption('sales');
    assert.ok((await updated).ok());
    assert.equal((await listMemoriesForRep(db, tid, a.id)).admin.length, 1);
    await click('#review-dialog button');
    await click('.rp-card-actions button.btn.primary');
    await click('#rp-archive');
    await page.waitForSelector('#review-list section');
    assert.match(await page.locator('#review-list').innerText(), /Ensayo archivado/);
  });
}
