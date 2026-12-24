import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mdPath = resolve(root, 'knowledge', 'IND_KNOWLEDGE.md');
const outPath = resolve(root, 'functions', 'api', '_swift_knowledge.js');

const content = readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n').trim();
const js = `// AUTO-GENERATED from knowledge/IND_KNOWLEDGE.md by scripts/sync-knowledge.mjs
// Edit knowledge/IND_KNOWLEDGE.md to update Indie's knowledge base.

export const SWIFT_KNOWLEDGE_DOC = ${JSON.stringify(content)};
export const IND_KNOWLEDGE_DOC = SWIFT_KNOWLEDGE_DOC;
`;

writeFileSync(outPath, js, 'utf8');
console.log('[sync-knowledge] Synced knowledge/IND_KNOWLEDGE.md -> functions/api/_swift_knowledge.js');
