// Optional regression tests for machines with Chrome. The network is restricted to loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { buildPreview } from '../scripts/local-build.mjs';
import { launchSite } from './site.mjs';
import * as crm from '../functions/api/_crm_db.js';
import { adminChecks } from './local-admin.mjs';
import { proposalChecks } from './local-more.mjs';
import { selectionChecks } from './local-race.mjs';
import { layoutChecks } from './local-ui.mjs';
import { mascotChecks } from './local-smoke.mjs';

test('CRM y vendedor en Chrome con datos ficticios', async (t) => {
  const build = await buildPreview();
  t.after(() => build.dispose());
  const site = await launchSite(build.output);
  t.after(() => site.stop());
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
  t.after(() => browser.close());
  const { origin, db } = site;
  const tid = 'ind-main';
  await crm.ensureDefaultTenant(db, tid);
  const [a] = await crm.listSalesReps(db, tid);
  const lead = (name) =>
    crm.createLead(db, tid, {
      name,
      assigned_to: a.name,
      status: 'qualified',
      priority: 'warm',
      email: 'test@example.test',
    });
  const ada = await lead('Ada Prueba');
  const ana = await lead('Ana Ruiz');

  const page = await browser.newPage({
    locale: 'es-AR',
    viewport: { width: 1410, height: 900 },
    serviceWorkers: 'block',
  });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const goto = (path) => page.goto(origin + path, { waitUntil: 'networkidle' });
  const click = (selector) => page.locator(selector).first().click();
  const context = { page, db, tid, a, ada, ana, origin, goto, click, output: build.output };
  await adminChecks(t, context);
  await proposalChecks(t, context);
  await selectionChecks(t, context);
  await layoutChecks(t, context);
  await mascotChecks(t, context);
  assert.deepEqual(errors, []);
});
