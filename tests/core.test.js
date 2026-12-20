import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanGroup, emptyState, importProfile, migrate, saveGroup } from '../src/core/model.js';
import { resolve, prepare, OPEN, correction, suggest } from '../src/core/engine.js';
import { compilePattern, evaluate } from '../src/core/validation.js';
import { applyAction, migrateDraft } from '../src/core/store.js';
import { routeFor } from '../src/adapters/chatgpt.js';
import { element } from '../src/ui/dom.js';

const a = 'chatgpt:c:first';
const b = 'chatgpt:c:second';
const draft = 'chatgpt:draft:temporary';
function group(phrase, extra = {}, fields = {}) {
  return { keyword: 'SECURITY', scope: 'conversation', rules: [{ description: phrase, ...fields }], ...extra };
}
const change = (state, key, action) => applyAction(state, key, action, state.revision);
const save = (state, key, value, origin = 'session', more = {}) =>
  change(state, key, { type: 'group-save', group: value, origin, ...more });
const ruleEntries = (rules, scope = 'conversation') => rules.map((rule, index) => {
  const record = cleanGroup(group(rule.description, { scope }, rule));
  return { rule: record.rules[0], group: record, key: `rule-${index}` };
});

test('create, edit, disable and rename rules with stable IDs and bounded history', () => {
  const state = emptyState();
  save(state, a, group('Validate all input.'));
  const previous = state.sessions[a].groups[0];
  save(state, a, { ...previous, keyword: 'INPUT', rules: [
    { ...previous.rules[0], enabled: false }, { description: 'Check data types.' },
  ] }, 'session', { source: { origin: 'session', id: previous.id } });
  const current = state.sessions[a].groups[0];
  assert.equal(current.id, previous.id);
  assert.equal(current.rules[0].id, previous.rules[0].id);
  assert.equal(current.version, 2);
  assert.equal(resolve(state, a).inactive.length, 1);
  assert.equal(state.sessions[a].history[0].previousKeyword, 'SECURITY');
  assert.deepEqual(state.sessions[a].history[0].changes.map(change => change.action), ['Edited', 'Added']);
  change(state, a, { type: 'settings', settings: { retention: 1 } });
  assert.equal(state.sessions[a].history.length, 1);
  assert.equal(resolve(state, b).effective.length, 0);
  assert.throws(() => applyAction(state, a, { type: 'delete-session' }, 0), /data changed/);
});

test('scope precedence selects a soft winner and keeps explicit globals and projects isolated', () => {
  const state = emptyState();
  change(state, a, { type: 'project-save', profile: { name: 'Project' } });
  const projectId = state.sessions[a].projectId;
  save(state, a, group('Write in French.', { scope: 'global' }, { severity: 'soft', conflictKey: 'language', choice: 'French' }), 'global');
  save(state, a, group('Write in Spanish.', { scope: 'project' }, { severity: 'soft', conflictKey: 'language', choice: 'Spanish' }), 'profile', { profileId: projectId });
  save(state, a, group('Write in German.', {}, { severity: 'soft', conflictKey: 'language', choice: 'German' }));
  save(state, a, group('Write in English.', { scope: 'turn' }, { severity: 'soft', conflictKey: 'language', choice: 'English' }));
  assert.equal(resolve(state, a).effective[0].rule.choice, 'english');
  assert.equal(resolve(state, b).effective[0].rule.choice, 'french');
  change(state, b, { type: 'project-attach', id: projectId });
  assert.equal(resolve(state, b).effective[0].rule.choice, 'spanish');
  const turn = state.sessions[a].groups.find(item => item.scope === 'turn');
  change(state, a, { type: 'consume', groups: [turn] });
  assert.equal(resolve(state, a).effective[0].rule.choice, 'german');
});

test('hard conflicts block anchoring until an explicit approval for current versions', () => {
  const state = emptyState();
  save(state, a, group('Do not use any ORM.'));
  save(state, a, group('Use an ORM.', { scope: 'turn' }));
  const conflict = resolve(state, a).conflicts[0];
  assert.equal(conflict.hard, true);
  assert.equal(prepare('Implement the API.', resolve(state, a)).blocked, true);
  change(state, a, { type: 'approve-conflict', ...conflict, choice: 'forbid' });
  assert.match(prepare('Implement the API.', resolve(state, a)).text, /Do not use any ORM/);
  const original = state.sessions[a].groups[0];
  save(state, a, { ...original, pinned: true }, 'session', { source: { origin: 'session', id: original.id } });
  assert.equal(prepare('Implement the API.', resolve(state, a)).blocked, true);
});

test('phases activate exclusively and include phase groups and descriptions', () => {
  const state = emptyState();
  for (const name of ['Explain', 'Answers', 'Revision']) {
    change(state, a, { type: 'phase-save', phase: { name, description: `Work on ${name}` } });
  }
  const [concept, answers, revision] = state.sessions[a].phases;
  save(state, a, group('Include a diagram.', { scope: 'phase', phaseId: concept.id }));
  change(state, a, { type: 'phase-status', id: concept.id, status: 'active' });
  assert.match(prepare('Show the result.', resolve(state, a)).text, /Include a diagram/);
  change(state, a, { type: 'phase-status', id: answers.id, status: 'active' });
  assert.equal(resolve(state, a).phases.filter(phase => phase.status === 'active').length, 1);
  assert.doesNotMatch(prepare('Show the result.', resolve(state, a)).text, /Include a diagram/);
  assert.match(prepare('Show the result.', resolve(state, a)).text, /Phase instructions: Work on Answers/);
  change(state, a, { type: 'phase-move', id: revision.id, step: -1 });
  assert.equal(resolve(state, a).phases[1].name, 'Revision');
});

test('prompt preserves original text, deduplicates rules and remains idempotent', () => {
  const state = emptyState();
  save(state, a, group('Use secure defaults.'));
  save(state, a, group('Use secure defaults.', { keyword: 'SAFE' }));
  const context = resolve(state, a);
  const first = prepare('Keep spaces.  \n\nSecond paragraph.', context);
  assert.ok(first.text.startsWith(first.original + '\n\n'));
  assert.equal(first.included.length, 2);
  assert.equal(first.text.match(/Use secure defaults\./g).length, 1);
  const second = prepare(first.text, context, first);
  assert.equal(first.text, second.text);
  assert.equal(second.text.split(OPEN).length, 2);
  assert.equal(prepare(first.text, context).blocked, true);
  assert.equal(prepare(first.text, { ...context, prompt: { ...context.prompt, mode: 'off' } }, first).text, first.original);
});

test('optional rules may yield to budget while oversized hard rules block the entire block', () => {
  const state = emptyState();
  save(state, a, group('Use native APIs.'));
  save(state, a, group('Write ' + 'long descriptions '.repeat(15), { keyword: 'STYLE' }, { severity: 'soft' }));
  change(state, a, { type: 'settings', settings: { mode: 'all', budget: 200 } });
  assert.equal(prepare('Draft.', resolve(state, a)).omitted, 1);
  save(state, a, group('Do not ' + 'add dependencies '.repeat(17)));
  const blocked = prepare('Draft.', resolve(state, a));
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.text, 'Draft.');
  assert.equal(blocked.included.length, 0);
  assert.match(blocked.error, /hard rules exceed/);
});

test('adaptive injection includes phase, recent and explicit keyword matches', () => {
  const entries = ruleEntries([
    { description: 'Keep the source readable.', severity: 'soft' },
    { description: 'Write a glossary.', severity: 'soft', updatedAt: '2025-01-02' },
    { description: 'Provide a diagram.', severity: 'soft' },
  ]);
  entries[0].group.keyword = 'STYLE';
  entries[1].group.keyword = 'GLOSSARY';
  entries[2].group.keyword = 'DIAGRAM';
  entries[2].group.scope = 'phase';
  const context = { effective: entries, conflicts: [], prompt: { mode: 'adaptive', budget: 1000, guard: true } };
  const result = prepare('Check STYLE.', context, undefined, Date.parse('2025-01-06'));
  assert.deepEqual(result.included, ['rule-2', 'rule-1', 'rule-0']);
});

test('validator flags imports and package additions, gives code line references and marks semantics for review', () => {
  const entries = ruleEntries([
    { description: 'Avoid ORM.', validationType: 'forbidden-imports', validationConfig: { values: ['typeorm'] } },
    { description: 'Avoid production dependencies.', validationType: 'forbidden-dependencies', validationConfig: { values: ['*'] } },
    { description: 'Use secure defaults.' },
    { description: 'Include a Definition heading.', validationType: 'required-headings', validationConfig: { values: ['Definition'] } },
    { description: 'Show JavaScript.', validationType: 'structure', validationConfig: { values: ['js'] } },
  ]);
  const output = ['## Definition', '```js', '// example', 'import source from "typeorm/subpath";', '```',
    '```json', '{"name":"sample","dependencies":{"axios":"1"}}', '```'].join('\n');
  const results = evaluate(output, entries, { inputLimit: 60000, evidenceLimit: 80 }, ['rule-0']);
  assert.deepEqual(results.map(result => result.status), ['VIOLATED', 'VIOLATED', 'MANUAL REVIEW', 'PASSED', 'PASSED']);
  assert.equal(results[0].line, 2);
  assert.equal(results[0].code, true);
  assert.equal(results[0].anchored, true);
  assert.match(results[0].excerpt, /typeorm/);
  assert.match(correction(results), /Avoid ORM/);
  assert.equal(evaluate('No manifest here.', [entries[1]], { inputLimit: 100, evidenceLimit: 80 })[0].status, 'UNCHECKED');
});

test('restricted patterns reject expensive syntax and sensitive evidence is withheld', () => {
  for (const pattern of ['(a+)+$', 'a|b', '\\1', 'a{1,32}b{1,32}', 'a{90}', '^.{2}$'.repeat(50)]) {
    assert.throws(() => compilePattern(pattern));
  }
  assert.equal(compilePattern('^item[0-9]{2,4}$').test('item123'), true);
  const entries = ruleEntries([{ description: 'Audit credentials.', validationType: 'pattern',
    validationConfig: { pattern: 'password[ ]{0,8}=', match: 'forbid', sensitive: true } }]);
  assert.equal(evaluate('password = very-secret', entries, { inputLimit: 100, evidenceLimit: 80 })[0].excerpt, '[Matched text withheld]');
  assert.equal(evaluate('clean', entries, { inputLimit: 100, evidenceLimit: 80 })[0].status, 'MANUAL REVIEW');
  assert.equal(evaluate('x'.repeat(150), entries, { inputLimit: 100, evidenceLimit: 80 })[0].status, 'UNCHECKED');
});

test('import round trips examples and rejects malformed, oversized and unsafe input', () => {
  for (const path of ['engineering-prep', 'developer-project']) {
    const profile = importProfile(readFileSync(new URL(`../examples/${path}.json`, import.meta.url), 'utf8'));
    const again = importProfile(JSON.stringify(profile));
    assert.notEqual(again.id, profile.id);
    assert.deepEqual({ ...again, id: profile.id }, profile);
  }
  for (const bad of ['nope', '[]', '{"schemaVersion":23}', ' '.repeat(220001), '{"schemaVersion":1,"name":"X","id":"__proto__"}']) {
    assert.throws(() => importProfile(bad));
  }
  assert.throws(() => importProfile(JSON.stringify({ schemaVersion: 1, name: 'Bad',
    groups: [group('Test.', { scope: 'global' })] })));
});

test('migration upgrades older settings and draft data never replaces an existing conversation', () => {
  const state = migrate({ schemaVersion: 0, settings: { side: 'left' }, sessions: { [draft]: {
    groups: [group('Keep the draft.')],
  } } });
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.settings.side, 'left');
  assert.equal(state.settings.inputLimit, 24000);
  save(state, b, group('Keep the separate conversation.'));
  assert.equal(migrateDraft(state, draft, b), false);
  assert.equal(migrateDraft(state, draft, a), true);
  assert.equal(resolve(state, a).effective[0].rule.description, 'Keep the draft.');
  assert.equal(state.sessions[draft], undefined);
  assert.throws(() => migrate({ schemaVersion: 99 }));
});

test('natural language capture keeps suggestions separate from persistent state', () => {
  assert.equal(suggest('Do not use any ORM.')[0].keyword, 'NO-ORM');
  assert.equal(suggest('Please target developers instead.', true)[0].keyword, 'DEVELOPERS');
  assert.equal(suggest('We are discussing a project.').length, 0);
});

test('route matching scopes chats and declines unrelated origins or pages', () => {
  assert.deepEqual(routeFor('https://chatgpt.com/c/abc?ref=anything'), { key: 'chatgpt:c:abc', lane: '' });
  assert.deepEqual(routeFor('https://chatgpt.com/g/g-example/c/abc'), { key: 'chatgpt:c:abc', lane: 'g-example' });
  assert.deepEqual(routeFor('https://chatgpt.com/uc/abc'), { key: 'chatgpt:uc:abc', lane: '' });
  assert.equal(routeFor('https://chatgpt.com/share/abc'), null);
  assert.equal(routeFor('https://example.com/c/abc'), null);
});

test('DOM builder appends imported markup as literal text', () => {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => ({ tag, children: [], setAttribute() {}, append(value) { this.children.push(value); } }) };
  try {
    const attack = '<img src=x onerror="alert(1)">';
    assert.deepEqual(element('p', {}, attack).children, [attack]);
  } finally { globalThis.document = previous; }
});

test('group updates retain unchanged rule timestamps', () => {
  const before = saveGroup(null, group('Retain timestamp.'), '2026-01-01T00:00:00.000Z');
  const after = saveGroup(before, { ...before, name: 'New name' }, '2026-02-01T00:00:00.000Z');
  assert.equal(after.rules[0].updatedAt, before.rules[0].updatedAt);
});

test('draft promotion carries approved conflicts and locally keyed check results', () => {
  const state = emptyState();
  save(state, draft, group('Use an ORM.'));
  save(state, draft, group('Do not use any ORM.'));
  const conflict = resolve(state, draft).conflicts[0];
  change(state, draft, { type: 'approve-conflict', ...conflict, choice: 'forbid' });
  const results = evaluate('Example', resolve(state, draft).effective, state.settings);
  change(state, draft, { type: 'response', turn: { id: 'reply', results } });
  assert.equal(migrateDraft(state, draft, a), true);
  assert.equal(resolve(state, a).conflicts[0].winner, 'forbid');
  assert.ok(state.sessions[a].turns[0].results[0].key.startsWith(a + '/'));
});

test('required and forbidden literal checks preserve uncertainty on truncated responses', () => {
  const entries = ruleEntries([
    { description: 'Include a signature.', validationType: 'required-text', validationConfig: { values: ['Sincerely'] } },
    { description: 'Avoid placeholder text.', validationType: 'forbidden-text', validationConfig: { values: ['lorem ipsum'] } },
  ]);
  const settings = { inputLimit: 30, evidenceLimit: 32 };
  assert.deepEqual(evaluate('Lorem Ipsum', entries, settings).map(item => item.status), ['VIOLATED', 'VIOLATED']);
  assert.deepEqual(evaluate('Lorem Ipsum '.repeat(9), entries, settings).map(item => item.status), ['UNCHECKED', 'VIOLATED']);
  assert.deepEqual(evaluate('SINCERELY', entries, settings).map(item => item.status), ['PASSED', 'PASSED']);
});
