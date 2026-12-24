import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://indconstruction.com',
  output: 'static',
  devToolbar: { enabled: false },
  vite: {
    server: {
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.ind-inbox/**'] },
      watch: { ignored: ['**/.ind-inbox/**'] },
    },
  },
});
