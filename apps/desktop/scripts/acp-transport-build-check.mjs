// Build the host transport entry without registering an engine.
import { build } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const outDir = await mkdtemp(join(tmpdir(), 'anycode-acp-build-'));
try {
  await build({configFile:false, logLevel:'error', build:{target:'node22',outDir,emptyOutDir:true,lib:{entry:fileURLToPath(new URL('../src/host/engines/acp/transport.ts',import.meta.url)),formats:['es'],fileName:()=> 'transport.mjs'},rollupOptions:{external:id=>id.startsWith('node:')}}});
  const result = await import(pathToFileURL(join(outDir,'transport.mjs')).href);
  if (typeof result.AcpTransport !== 'function') throw Error('Transport missing from build');
  console.log('ACP host transport build/import ok');
} finally { await rm(outDir,{recursive:true,force:true}); }
