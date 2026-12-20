import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { emptyState, importProfile } from '../src/core/model.js';
import { prepare, resolve } from '../src/core/engine.js';
import { evaluate } from '../src/core/validation.js';

async function bytes(path) {
  const info = await stat(path);
  if (info.isFile()) return info.size;
  const files = await readdir(path);
  return (await Promise.all(files.map(file => bytes(join(path, file))))).reduce((a, b) => a + b, 0);
}

function measure(label, action) {
  for (let index = 0; index < 40; index++) action();
  const durations = [];
  for (let index = 0; index < 400; index++) {
    const before = performance.now();
    action();
    durations.push(performance.now() - before);
  }
  durations.sort((a, b) => a - b);
  console.log(`${label}: median ${durations[200].toFixed(3)} ms, p95 ${durations[379].toFixed(3)} ms`);
}

const state = emptyState();
const profile = importProfile(await readFile('examples/developer-project.json', 'utf8'));
const key = 'chatgpt:c:performance';
state.profiles.push(profile);
state.sessions[key] = { projectId: profile.id, groups: [], phases: [], phaseOrder: [], phaseStates: { implementation: 'active' }, approvals: [] };
const context = resolve(state, key);
const sample = ('An explanation with controlled input and a predictable shape.\n'.repeat(450)).slice(0, 23700)
  + '\n```js\nimport orm from "typeorm";\n```\n```json\n{"dependencies":{"typeorm":"1"}}\n```';

const installed = (await Promise.all(['manifest.json', 'src', 'icons'].map(bytes))).reduce((a, b) => a + b, 0);
console.log(`Extension manifest, source and icons: ${installed.toLocaleString('en-US')} bytes`);
console.log(`Sample: ${context.effective.length} active rules, ${sample.length.toLocaleString('en-US')} response characters`);
measure('Scope resolution and prompt preparation', () => prepare('Implement the API using strict types.', resolve(state, key)));
measure('Deterministic response checks', () => evaluate(sample, context.effective, state.settings));
