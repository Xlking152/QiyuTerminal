import path from 'node:path';
import { claimNativeStart } from './native-start.mjs';

const claimed = claimNativeStart(path.resolve(import.meta.dirname, '../..'));
if (claimed && process.argv.includes('--smoke')) console.log('DESKTOP_SMOKE entry-claimed');
