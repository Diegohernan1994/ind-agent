import { buildPreview } from './local-build.mjs';
import { launchSite } from '../tests/site.mjs';

// This loopback-only preview has no production bindings and no outbound network.
const build = await buildPreview();
const site = await launchSite(build.output).catch(async (err) => {
  await build.dispose();
  throw err;
});
console.log('Web local  ' + site.origin + '/');
console.log('CRM local  ' + site.origin + '/crm/');
console.log('Usá datos ficticios. La base temporal se descarta al detener el servidor con Ctrl+C.');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await site.stop();
    await build.dispose();
    process.exit(0);
  });
}
