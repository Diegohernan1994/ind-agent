import { defineConfig } from 'astro/config';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Some Windows workspaces allow writing files but block Vite's directory renames.
const cache =
  process.platform === 'win32'
    ? join(
        tmpdir(),
        'ind-astro-' +
          createHash('sha256')
            .update(import.meta.url)
            .digest('hex')
            .slice(0, 12),
      )
    : '';

export default defineConfig({
  site: 'https://indconstruction.com',
  output: 'static',
  ...(cache && { cacheDir: join(cache, 'astro') }),
  devToolbar: { enabled: false },
  vite: {
    ...(cache && { cacheDir: join(cache, 'vite') }),
    server: {
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.ind-inbox/**'] },
      watch: { ignored: ['**/.ind-inbox/**'] },
    },
  },
});
