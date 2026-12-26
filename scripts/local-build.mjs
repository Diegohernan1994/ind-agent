import { mkdtemp, symlink, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Local verification must never empty a deployment build or use remote bindings.
// Astro resolves prerender dependencies from the output directory on Windows.
export async function buildPreview() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const scratch = await mkdtemp(join(tmpdir(), 'ind-crm-'));
  const output = join(scratch, 'dist');
  const modules = join(scratch, 'node_modules');
  let linked = false;
  const dispose = async () => {
    if (linked) await unlink(modules);
    await rm(scratch, { recursive: true, force: true });
  };
  try {
    await symlink(join(root, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
    execFileSync(
      process.execPath,
      [join(root, 'node_modules/astro/bin/astro.mjs'), 'build', '--root', root, '--outDir', output],
      {
        cwd: scratch,
        stdio: 'inherit',
        windowsHide: true,
        env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
      },
    );
    return { output, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}
