import {
  LIMIT, SCHEMA, cleanSettings, cleanPhase, cleanProfile, emptySession, emptyState, id,
  importProfile, isSessionKey, now, saveGroup, phasesFor,
} from './model.js';
import { resolve } from './engine.js';

export const STORAGE = 'bruce-state';

function move(items, index, step) {
  const destination = index + step;
  if (index < 0 || ![-1, 1].includes(step) || destination < 0 || destination >= items.length) return;
  [items[index], items[destination]] = [items[destination], items[index]];
}

function bounded(items, item, limit) {
  items.unshift(item);
  items.length = Math.min(items.length, limit);
}

function remember(history, previous, group, limit) {
  const rules = (group ?? previous).rules;
  const old = new Map(previous?.rules.map(rule => [rule.id, rule]) ?? []);
  const next = new Map(group?.rules.map(rule => [rule.id, rule]) ?? []);
  const changes = [];
  for (const ruleId of new Set([...old.keys(), ...next.keys()])) {
    const before = old.get(ruleId);
    const after = next.get(ruleId);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changes.push({
      ruleId, action: !before ? 'Added' : !after ? 'Removed' : 'Edited',
      before: before?.description.slice(0, 180), after: after?.description.slice(0, 180),
      severity: after?.severity, enabled: after?.enabled,
    });
  }
  const entry = group ?? previous;
  bounded(history, {
    id: entry.id, keyword: entry.keyword, version: entry.version, at: now(),
    action: !previous ? 'Created' : !group ? 'Deleted' : 'Updated',
    previousKeyword: previous?.keyword !== group?.keyword ? previous?.keyword : undefined,
    changes: rules.length ? changes : [],
  }, limit);
}

function persistSession(state, key, session) {
  if (!Object.hasOwn(state.sessions, key) && Object.keys(state.sessions).length >= LIMIT.sessions) {
    throw new Error(`BRUCE has reached its ${LIMIT.sessions}-conversation limit. Delete unused conversation data to make room.`);
  }
  state.sessions[key] = session;
}

export function migrateDraft(state, from, to) {
  if (!isSessionKey(from) || !isSessionKey(to) || !from.startsWith('chatgpt:draft:') || to.startsWith('chatgpt:draft:') || !state.sessions[from] || state.sessions[to]) return false;
  const session = state.sessions[from];
  const prefix = from + '/';
  const relocate = key => key.startsWith(prefix) ? to + key.slice(from.length) : key;
  for (const approval of session.approvals) {
    approval.signature = approval.signature.split('\n').map(value => {
      const [ruleKey, version, updatedAt, choice] = JSON.parse(value);
      return JSON.stringify([relocate(ruleKey), version, updatedAt, choice]);
    }).sort().join('\n');
  }
  for (const turn of session.turns) for (const item of turn.results) item.key = relocate(item.key);
  state.sessions[to] = session;
  delete state.sessions[from];
  state.revision++;
  return true;
}

export function snapshot(state, key) {
  return { ...state, sessions: state.sessions[key] ? { [key]: state.sessions[key] } : {} };
}

function groupOwner(state, session, action) {
  if (action.origin === 'global') return { groups: state.globals, scopes: ['global'], history: state.history };
  if (action.origin === 'profile') {
    const profile = state.profiles.find(item => item.id === action.profileId);
    if (!profile) throw new Error('Choose an existing project.');
    profile.history ??= [];
    return { groups: profile.groups, scopes: ['project', 'phase'], history: profile.history, profile };
  }
  if (action.origin === 'session') return { groups: session.groups, scopes: ['conversation', 'phase', 'turn'], history: session.history };
  throw new Error('Unknown group collection.');
}

function triplet(state, session, action) {
  const target = groupOwner(state, session, action);
  const source = action.source ? groupOwner(state, session, action.source) : target;
  const oldIndex = source.groups.findIndex(group => group.id === (action.source?.id ?? action.id));
  if (action.source && oldIndex < 0) throw new Error('The original constraint no longer exists.');
  return { target, source, oldIndex, existing: source.groups[oldIndex] };
}

function changeGroup(state, session, action) {
  const { target, source, oldIndex, existing } = triplet(state, session, action);
  const limit = state.settings.retention;
  if (action.type === 'group-save') {
    const same = target.groups === source.groups;
    if ((!same || !existing) && target.groups.length >= LIMIT.groups) throw new Error('This collection has reached its constraint limit.');
    if (!same && target.groups.some(group => group.id === existing?.id)) throw new Error('This group already exists in the destination.');
    const group = saveGroup(existing, { ...action.group, id: existing?.id ?? id() });
    if (!target.scopes.includes(group.scope)) throw new Error('This scope does not belong to the selected collection.');
    const project = target.profile ?? state.profiles.find(item => item.id === session.projectId);
    const phases = target.profile ? target.profile.phases : phasesFor(session, project);
    if (group.scope === 'phase' && !phases.some(phase => phase.id === group.phaseId)) throw new Error('Choose an existing phase.');
    if (existing && same) target.groups[oldIndex] = group;
    else {
      if (existing) source.groups.splice(oldIndex, 1);
      target.groups.push(group);
    }
    remember(target.history, existing, group, limit);
  } else if (existing && action.type === 'group-delete') {
    target.groups.splice(oldIndex, 1);
    remember(target.history, existing, null, limit);
  } else if (existing && action.type === 'group-move') {
    const peers = target.groups.filter(group => group.pinned === existing.pinned);
    move(peers, peers.indexOf(existing), action.step);
    let index = 0;
    for (let i = 0; i < target.groups.length; i++) {
      if (target.groups[i].pinned === existing.pinned) target.groups[i] = peers[index++];
    }
  }
  return action.origin === 'session' || action.source?.origin === 'session';
}

function profileAction(state, session, action) {
  const index = state.profiles.findIndex(profile => profile.id === action.id);
  const existing = state.profiles[index];
  if (action.type === 'project-attach') {
    if (action.id && !existing) throw new Error('This project no longer exists.');
    session.projectId = existing?.id ?? null;
  } else if (action.type === 'project-delete' && existing) {
    state.profiles.splice(index, 1);
    for (const item of Object.values(state.sessions)) if (item.projectId === existing.id) item.projectId = null;
    if (session.projectId === existing.id) session.projectId = null;
  } else if (action.type === 'project-save' || action.type === 'project-import') {
    if (action.id && !existing) throw new Error('This project no longer exists.');
    if (!existing && state.profiles.length >= LIMIT.profiles) throw new Error('The project limit has been reached.');
    const profile = action.type === 'project-import' ? importProfile(action.text) : cleanProfile({
      ...existing, ...action.profile, schemaVersion: SCHEMA, id: existing?.id ?? id(),
      groups: existing?.groups ?? [], phases: existing?.phases ?? [],
    });
    if (existing) state.profiles[index] = { ...profile, history: existing.history ?? [] };
    else {
      state.profiles.push(profile);
      session.projectId = profile.id;
    }
  }
  return action.type === 'project-attach' || !existing;
}

function phaseAction(state, session, action) {
  const profile = state.profiles.find(item => item.id === session.projectId);
  const inProject = action.origin === 'profile';
  if (inProject && !profile) throw new Error('Choose a project before editing its phases.');
  const phases = inProject ? profile.phases : phasesFor(session, profile);
  const existing = phases.find(phase => phase.id === action.id);
  if (action.id && !existing) throw new Error('This phase no longer exists.');
  if (action.type === 'phase-save') {
    if (!existing && (inProject ? phases.length : new Set([...phases, ...session.phases].map(phase => phase.id)).size) >= LIMIT.phases) {
      throw new Error('The phase limit has been reached.');
    }
    const phase = cleanPhase({ ...action.phase, id: existing?.id ?? id(), order: existing?.order ?? phases.length });
    if (inProject && !existing && phasesFor(session, profile).length >= LIMIT.phases) throw new Error('The conversation has reached its phase limit.');
    const target = inProject ? profile.phases : session.phases;
    const index = target.findIndex(item => item.id === phase.id);
    if (index < 0) target.push(phase);
    else target[index] = phase;
  } else if (action.type === 'phase-move' && existing) {
    move(phases, phases.indexOf(existing), action.step);
    if (inProject) phases.forEach((phase, index) => { phase.order = index; });
    else session.phaseOrder = phases.map(phase => phase.id);
  } else if (action.type === 'phase-status' && existing && !inProject) {
    if (!['active', 'completed', 'pending', 'skipped'].includes(action.status)) throw new Error('Invalid phase status.');
    if (action.status === 'active') {
      for (const phase of phases) if (phase.status === 'active') session.phaseStates[phase.id] = 'pending';
    }
    session.phaseStates[existing.id] = action.status;
  } else if (action.type === 'phase-delete' && existing) {
    const collection = inProject ? profile : session;
    const own = collection.phases.findIndex(phase => phase.id === existing.id);
    if (own < 0) throw new Error('This phase belongs to the project. Edit it in the project phases.');
    if (collection.groups.some(group => group.phaseId === existing.id)) throw new Error('Move or delete the phase constraints first.');
    if (inProject && Object.values(state.sessions).some(item => item.projectId === profile.id && item.groups.some(group => group.phaseId === existing.id))) {
      throw new Error('A conversation uses this phase for its constraints.');
    }
    collection.phases.splice(own, 1);
    if (inProject) collection.phases.forEach((phase, index) => { phase.order = index; });
    else {
      session.phaseOrder = session.phaseOrder.filter(value => value !== existing.id);
      delete session.phaseStates[existing.id];
    }
  }
  return !inProject;
}

const resultStatuses = ['UNCHECKED', 'MANUAL REVIEW', 'PASSED', 'VIOLATED'];
const safeText = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';

function cleanTurn(turn, settings) {
  if (typeof turn?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(turn.id)) throw new Error('Invalid response identifier.');
  const results = Array.isArray(turn.results) ? turn.results.slice(0, LIMIT.groups * LIMIT.rules * 3).map(result => ({
    key: safeText(result.key, 300), ruleId: safeText(result.ruleId, 80), keyword: safeText(result.keyword, 26),
    description: safeText(result.description, 420), reason: safeText(result.reason, 160),
    excerpt: safeText(result.excerpt, settings.evidenceLimit),
    status: resultStatuses.includes(result.status) ? result.status : 'UNCHECKED',
    anchored: result.anchored === true, code: result.code === true,
    line: Number.isInteger(result.line) && result.line > 0 ? result.line : undefined,
  })) : [];
  return { id: turn.id, nodeId: safeText(turn.nodeId, 120), at: now(), results };
}

function trim(state) {
  state.history = state.history.slice(0, state.settings.retention);
  for (const profile of state.profiles) profile.history = (profile.history ?? []).slice(0, state.settings.retention);
  for (const session of Object.values(state.sessions)) {
    session.history = session.history.slice(0, state.settings.retention);
    session.turns = session.turns.slice(0, state.settings.retention);
    for (const turn of session.turns) {
      for (const result of turn.results) result.excerpt = result.excerpt.slice(0, state.settings.evidenceLimit);
    }
  }
}

export function applyAction(state, key, action, revision) {
  if (!isSessionKey(key)) throw new Error('Open a supported ChatGPT conversation.');
  if (!action || typeof action.type !== 'string') throw new Error('Invalid BRUCE action.');
  const type = action.type;
  const concurrent = ['response', 'consume', 'settings-patch'].includes(type);
  if (!concurrent && state.revision !== revision) throw new Error('BRUCE data changed. Reopen the editor or review the current values and try again.');
  const session = state.sessions[key] ?? emptySession();
  let keep = false;
  if (type.startsWith('group-') && ['group-save', 'group-delete', 'group-move'].includes(type)) {
    keep = changeGroup(state, session, action);
  } else if (['project-attach', 'project-delete', 'project-save', 'project-import'].includes(type)) {
    keep = profileAction(state, session, action);
  } else if (['phase-save', 'phase-move', 'phase-status', 'phase-delete'].includes(type)) {
    keep = phaseAction(state, session, action);
  } else if (type === 'settings' || type === 'settings-patch') {
    const fields = type === 'settings-patch'
      ? Object.fromEntries(Object.entries(action.settings).filter(([field]) => ['width', 'hidden', 'collapsed'].includes(field)))
      : action.settings;
    state.settings = cleanSettings({ ...state.settings, ...fields });
    if (type === 'settings') trim(state);
  } else if (type === 'approve-conflict') {
    const conflict = resolve(state, key).conflicts.find(item => item.key === action.key);
    if (!conflict?.hard || !conflict.choices.includes(action.choice) || conflict.signature !== action.signature) {
      throw new Error('The conflicting rules changed. Review them again.');
    }
    session.approvals = session.approvals.filter(item => item.key !== conflict.key);
    bounded(session.approvals, { key: conflict.key, signature: conflict.signature, choice: action.choice }, 24);
    keep = true;
  } else if (type === 'consume') {
    const requested = Array.isArray(action.groups) ? action.groups.slice(0, LIMIT.groups) : [];
    session.groups = session.groups.map(group => {
      if (group.scope !== 'turn' || !group.enabled || !requested.some(item => item.id === group.id && item.version === group.version)) return group;
      const updated = { ...group, enabled: false, version: group.version + 1 };
      remember(session.history, group, updated, state.settings.retention);
      keep = true;
      return updated;
    });
    if (!keep) return state;
  } else if (type === 'response') {
    const turn = cleanTurn(action.turn, state.settings);
    const index = session.turns.findIndex(item => item.id === turn.id);
    if (index !== -1) {
      if (!action.recheck) return state;
      const previous = session.turns[index];
      for (const result of turn.results) {
        const old = previous.results.find(item => item.key === result.key && item.description === result.description);
        if (old) {
          result.anchored = old.anchored;
          if (result.status === old.status && result.reason === old.reason && result.excerpt === old.excerpt) {
            result.disposition = old.disposition;
          }
        }
      }
      session.turns.splice(index, 1);
    }
    bounded(session.turns, turn, state.settings.retention);
    keep = true;
  } else if (type === 'disposition') {
    const result = session.turns.find(item => item.id === action.turnId)?.results.find(item => item.key === action.key);
    if (!result || result.status !== 'VIOLATED' || !['dismissed', 'approved', ''].includes(action.value)) throw new Error('That finding is no longer available.');
    result.disposition = action.value;
    keep = true;
  } else if (type === 'clear-compliance') {
    session.turns = [];
    keep = Boolean(state.sessions[key]);
  } else if (type === 'delete-session') {
    delete state.sessions[key];
  } else if (type === 'reset') {
    return { ...emptyState(), revision: state.revision + 1, epoch: id() };
  } else {
    throw new Error('Unknown BRUCE action.');
  }
  if (keep) persistSession(state, key, session);
  state.revision++;
  return state;
}
