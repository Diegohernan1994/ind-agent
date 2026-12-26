import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildPreview } from '../scripts/local-build.mjs';

test('Astro compila la mascota, el CRM y los escritorios de ventas', async () => {
  const site = await buildPreview();
  const html = (page) => readFile(join(site.output, page, 'index.html'), 'utf8');
  try {
    assert.match(await html(''), /ind-chat-reset-btn/);
    assert.match(await html('crm'), /review-memories/);
    for (const slug of ['ethan', 'noah', 'liam', 'mason', 'desk']) {
      assert.match(await html('vendedor/' + slug), /rep-turn\.js/);
    }
    assert.match(await readFile(join(site.output, 'crm', 'rep-turn.js'), 'utf8'), /renderIndieTurn/);
  } finally {
    await site.dispose();
  }
});
