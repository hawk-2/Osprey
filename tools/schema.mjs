import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const repo = process.argv[2];
if (!repo) throw new Error('Pass the path to the LMSpec checkout');
const revision = execFileSync('git', ['-C', repo, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
const descriptor = readFileSync(repo + '/bindings/lmspec.binpb');
writeFileSync(new URL('../src/schema.generated.mjs', import.meta.url),
  `// Generated from LMSpec ${revision} bindings/lmspec.binpb.\nexport default '${descriptor.toString('base64')}';\n`);
