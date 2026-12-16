import fs from 'node:fs';
import path from 'node:path';
import { cliArtifact } from '../src/providers/__test-fixtures__/opencode2/artifacts.js';

const signal = AbortSignal.timeout(60000);
const { name, filename, file, verify } = cliArtifact();
const response = await fetch(`https://registry.npmjs.org/${name}/-/${filename}`, { signal, redirect: 'error' });
if (!response.ok) throw new Error(`Failed to fetch ${filename}: ${response.status}`);
const archive = new Uint8Array(await response.arrayBuffer());
verify(archive);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, archive);
