import { compilePattern, validationTypes } from './validation.js';

export const SCHEMA = 1;
export const LIMIT = Object.freeze({ profiles: 24, sessions: 300, groups: 32, rules: 12, phases: 24, importBytes: 220_000 });
export const SCOPES = ['global', 'project', 'conversation', 'phase', 'turn'];
export const SEVERITIES = ['hard', 'soft', 'informational'];
export const MODES = ['off', 'hard', 'adaptive', 'all'];
export const STATUSES = ['pending', 'active', 'completed', 'skipped'];
export const DEFAULT_PROMPT = Object.freeze({ mode: 'adaptive', budget: 1800, suggestions: true, guard: true });
export const DEFAULT_SETTINGS = Object.freeze({
  ...DEFAULT_PROMPT, side: 'right', width: 356, theme: 'system', collapsed: false, hidden: false,
  retention: 16, inputLimit: 24000, evidenceLimit: 120,
});
export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();

function fail(label) { throw new Error(`Invalid ${label}.`); }
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label);
  return value;
}
function string(value, max, label, min = 0) {
  if (typeof value !== 'string' || value.length > max || value.trim().length < min) fail(label);
  return value.trim();
}
function identifier(value, label = 'identifier') {
  const result = string(value, 80, label, 1);
  if (!/^[a-zA-Z0-9_-]+$/.test(result) || ['__proto__', 'prototype', 'constructor'].includes(result)) fail(label);
  return result;
}
function choice(value, values, label) {
  if (!values.includes(value)) fail(label);
  return value;
}
function bool(value, label) {
  if (typeof value !== 'boolean') fail(label);
  return value;
}
function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) fail(label);
  return value;
}
function list(value, max, label, map) {
  if (!Array.isArray(value) || value.length > max) fail(label);
  return value.map(map);
}
function unique(items, label) {
  if (new Set(items.map(item => item.id)).size !== items.length) fail(`duplicate ${label}`);
  return items;
}
function date(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 32 || !Number.isFinite(Date.parse(value))) fail('timestamp');
  return new Date(value).toISOString();
}

export function cleanRule(value) {
  object(value, 'rule');
  const validationType = choice(value.validationType ?? 'manual', validationTypes, 'validation type');
  const config = object(value.validationConfig ?? {}, 'validation configuration');
  const validationConfig = { sensitive: bool(config.sensitive ?? false, 'evidence privacy setting') };
  if (validationType === 'pattern' || validationType === 'custom') {
    validationConfig.pattern = string(config.pattern, 120, 'pattern', 1);
    compilePattern(validationConfig.pattern);
    validationConfig.match = choice(config.match ?? 'require', ['require', 'forbid'], 'pattern direction');
  } else if (validationType !== 'manual') {
    validationConfig.values = list(config.values, 16, 'check values', item => string(item, 120, 'check value', 1));
    if (!validationConfig.values.length) fail('empty check values');
  }
  const conflictKey = string(value.conflictKey ?? '', 60, 'conflict key').toLowerCase();
  return {
    id: identifier(value.id ?? id()), description: string(value.description, 420, 'rule description', 1),
    severity: choice(value.severity ?? 'hard', SEVERITIES, 'severity'),
    enabled: bool(value.enabled ?? true, 'rule state'), conflictKey,
    choice: conflictKey ? string(value.choice, 60, 'conflict choice', 1).toLowerCase() : '',
    validationType, validationConfig,
    examples: list(value.examples ?? [], 4, 'examples', item => string(item, 200, 'example', 1)),
    createdAt: date(value.createdAt), updatedAt: date(value.updatedAt),
  };
}

export function cleanGroup(value, scopes = SCOPES) {
  object(value, 'group');
  if (value.schemaVersion !== undefined && value.schemaVersion !== SCHEMA) fail('group schema version');
  const scope = choice(value.scope, scopes, 'scope');
  const keyword = string(value.keyword, 26, 'keyword', 1).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,25}$/.test(keyword)) throw new Error('Use letters, numbers, hyphens or underscores for the keyword.');
  const rules = unique(list(value.rules, LIMIT.rules, 'rules', cleanRule), 'rule identifiers');
  if (!rules.length) throw new Error('Add at least one rule.');
  return {
    schemaVersion: SCHEMA, id: identifier(value.id ?? id()), keyword,
    name: string(value.name ?? keyword, 80, 'group name', 1),
    enabled: bool(value.enabled ?? true, 'group state'), pinned: bool(value.pinned ?? false, 'pin state'),
    scope, phaseId: scope === 'phase' ? identifier(value.phaseId, 'phase') : null,
    version: integer(value.version ?? 1, 1, Number.MAX_SAFE_INTEGER - 1, 'group version'),
    rules,
  };
}

export function cleanPhase(value) {
  object(value, 'phase');
  return {
    id: identifier(value.id ?? id()), name: string(value.name, 65, 'phase name', 1),
    description: string(value.description ?? '', 420, 'phase description'),
    criteria: string(value.criteria ?? '', 420, 'completion criteria'),
    order: integer(value.order ?? 0, 0, LIMIT.phases - 1, 'phase order'),
    status: choice(value.status ?? 'pending', STATUSES, 'phase status'),
  };
}

export function cleanPrompt(value = {}) {
  object(value, 'prompt preferences');
  return {
    mode: choice(value.mode ?? DEFAULT_PROMPT.mode, MODES, 'prompt mode'),
    budget: integer(value.budget ?? DEFAULT_PROMPT.budget, 200, 12000, 'prompt budget'),
    suggestions: bool(value.suggestions ?? DEFAULT_PROMPT.suggestions, 'suggestion preference'),
    guard: bool(value.guard ?? DEFAULT_PROMPT.guard, 'preparation guard'),
  };
}

export function cleanSettings(value) {
  return {
    ...cleanPrompt(value), side: choice(value.side, ['left', 'right'], 'sidebar side'),
    width: integer(value.width, 280, 540, 'sidebar width'),
    theme: choice(value.theme, ['system', 'light', 'dark'], 'theme'),
    collapsed: bool(value.collapsed, 'collapse state'), hidden: bool(value.hidden, 'visibility'),
    retention: integer(value.retention, 1, 40, 'history retention'),
    inputLimit: integer(value.inputLimit, 2000, 60000, 'validation input limit'),
    evidenceLimit: integer(value.evidenceLimit, 32, 240, 'evidence size'),
  };
}

export function cleanProfile(value) {
  object(value, 'project profile');
  if (value.schemaVersion !== SCHEMA) throw new Error('Unsupported project schema version.');
  const phases = unique(list(value.phases ?? [], LIMIT.phases, 'phases', cleanPhase), 'phase identifiers')
    .sort((a, b) => a.order - b.order).map((phase, order) => ({ ...phase, order, status: 'pending' }));
  const groups = unique(list(value.groups ?? [], LIMIT.groups, 'groups', group => cleanGroup(group, ['project', 'phase'])), 'group identifiers');
  if (groups.some(group => group.scope === 'phase' && !phases.some(phase => phase.id === group.phaseId))) fail('project phase reference');
  return {
    schemaVersion: SCHEMA, id: identifier(value.id ?? id()), name: string(value.name, 80, 'project name', 1),
    defaultSeverity: choice(value.defaultSeverity ?? 'hard', SEVERITIES, 'default severity'),
    prompt: cleanPrompt(value.prompt), phases, groups,
  };
}

export function importProfile(text) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > LIMIT.importBytes) {
    throw new Error('Project files must be 220 KB or smaller.');
  }
  let value;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('The project file is not valid JSON.'); }
  return { ...cleanProfile(value), id: id() };
}

export function saveGroup(previous, input, timestamp = now()) {
  const group = cleanGroup({ ...input, version: previous ? previous.version + 1 : 1 });
  group.rules = group.rules.map(rule => {
    const old = previous?.rules.find(item => item.id === rule.id);
    const unchanged = old && JSON.stringify({ ...rule, createdAt: null, updatedAt: null })
      === JSON.stringify({ ...old, createdAt: null, updatedAt: null });
    return { ...rule, createdAt: old?.createdAt ?? timestamp, updatedAt: unchanged ? old.updatedAt : timestamp };
  });
  return group;
}

export function emptySession() {
  return { projectId: null, groups: [], phases: [], phaseStates: {}, phaseOrder: [], approvals: [], turns: [], history: [] };
}

export function emptyState() {
  return { schemaVersion: SCHEMA, revision: 0, settings: { ...DEFAULT_SETTINGS }, globals: [], profiles: [], sessions: {}, history: [] };
}

export function migrate(value) {
  if (value === undefined) return emptyState();
  object(value, 'stored BRUCE data');
  if (value.schemaVersion === SCHEMA) return value;
  if (value.schemaVersion === 0) {
    const fresh = emptyState();
    fresh.settings = cleanSettings({ ...DEFAULT_SETTINGS, ...value.settings });
    fresh.globals = unique(list(value.globals ?? [], LIMIT.groups, 'global groups', group => cleanGroup({ ...group, schemaVersion: SCHEMA }, ['global'])), 'global group identifiers');
    fresh.profiles = unique(list(value.profiles ?? [], LIMIT.profiles, 'projects', profile => cleanProfile({
      ...profile, schemaVersion: SCHEMA, groups: (profile.groups ?? []).map(group => ({ ...group, schemaVersion: SCHEMA })),
    })), 'project identifiers');
    for (const [key, session] of Object.entries(value.sessions ?? {})) {
      if (!isSessionKey(key) || Object.keys(fresh.sessions).length >= LIMIT.sessions) fail('stored conversation key');
      const projectId = session.projectId && fresh.profiles.some(profile => profile.id === session.projectId) ? session.projectId : null;
      const groups = unique(list(session.groups ?? [], LIMIT.groups, 'conversation groups', group => cleanGroup({
        ...group, schemaVersion: SCHEMA,
      }, ['conversation', 'phase', 'turn'])), 'conversation group identifiers');
      fresh.sessions[key] = { ...emptySession(), projectId, groups };
    }
    return fresh;
  }
  throw new Error('Stored data uses an unsupported BRUCE schema. Export with a compatible version or reset BRUCE.');
}

export function isSessionKey(key) {
  return typeof key === 'string' && /^chatgpt:(?:c|uc|draft):[a-zA-Z0-9_-]{1,110}$/.test(key);
}

export function phasesFor(session, profile) {
  const phases = new Map((profile?.phases ?? []).map(phase => [phase.id, phase]));
  for (const phase of session.phases) phases.set(phase.id, phase);
  const order = [...new Set([...session.phaseOrder, ...phases.keys()])];
  let activeFound = false;
  return order.filter(key => phases.has(key)).map((key, index) => {
    const phase = phases.get(key);
    let status = session.phaseStates[key] ?? 'pending';
    if (status === 'active') {
      if (activeFound) status = 'pending';
      activeFound = true;
    }
    return { ...phase, status, order: index };
  });
}
