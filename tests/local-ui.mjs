import assert from 'node:assert/strict';
import { createSalesRep, updateSalesRep } from '../functions/api/_crm_db.js';
export async function layoutChecks(t, { page, db, tid, goto }) {
  await t.test('La cabecera del escritorio respeta las pantallas pequeñas', async () => {
    await goto('/vendedor/mason/');
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
  });
  await t.test(
    'El escritorio de un vendedor nuevo conserva su dirección tras un cambio de nombre',
    async () => {
      const id = (await createSalesRep(db, tid, { name: 'Marina Test', email: 'm@example.test' })).id;
      const path = '/vendedor/desk/?id=' + encodeURIComponent(id);
      await goto(path);
      assert.equal(await page.locator('#side-name').textContent(), 'Marina Test');
      await updateSalesRep(db, tid, id, { name: 'Luz Test' });
      await goto(path);
      assert.equal(await page.locator('#side-name').textContent(), 'Luz Test');
    },
  );
}
