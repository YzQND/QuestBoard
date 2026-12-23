import { mkdirSync } from 'node:fs';
import { runtime } from './runtime.mjs';
import { installReason } from './update.mjs';
import { supervise } from './update-host.mjs';

const profile = runtime();
mkdirSync(profile.dir, { recursive: true });
if ((process.send && process.argv.includes('--trial')) || installReason(profile)) await import('./service.mjs');
else await supervise(profile);
