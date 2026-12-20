import { SCOPES, SEVERITIES, emptySession, phasesFor } from './model.js';

const normalize = text => text.toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
const compare = (a, b) => SCOPES.indexOf(b.group.scope) - SCOPES.indexOf(a.group.scope)
  || SEVERITIES.indexOf(a.rule.severity) - SEVERITIES.indexOf(b.rule.severity)
  || Number(b.group.pinned) - Number(a.group.pinned);

function decisions(rule) {
  const result = [];
  if (rule.conflictKey) result.push([`decision:${rule.conflictKey}`, rule.choice]);
  const description = normalize(rule.description);
  const negative = /^(?:never|do not|must not|don't|avoid|forbid)\s+(.+)$/.exec(description);
  const positive = /^(?:(?:always|must|only)\s+)?((?:use|include|add|allow|install|write|return|store|require|target|follow|enable|disable|output)\s+.+)$/.exec(description);
  if (negative || positive) {
    const subject = (negative?.[1] ?? positive[1]).replace(/\b(?:any|a|an|the)\s+/g, '');
    result.push([`instruction:${subject}`, negative ? 'forbid' : 'require']);
  }
  const { validationType: type, validationConfig: config } = rule;
  if (type === 'required-text' || type === 'forbidden-text') {
    for (const value of config.values) result.push([`text:${value.toLowerCase()}`, type === 'required-text' ? 'require' : 'forbid']);
  }
  if (type === 'pattern' || type === 'custom') result.push([`pattern:${config.pattern}`, config.match]);
  return result;
}

export function resolve(state, sessionKey) {
  const session = state.sessions[sessionKey] ?? emptySession();
  const profile = state.profiles.find(item => item.id === session.projectId);
  const phases = phasesFor(session, profile);
  const phase = phases.find(item => item.status === 'active');
  const groups = [
    ...session.groups.map(group => ({ group, owner: sessionKey, origin: 'session' })),
    ...(profile?.groups ?? []).map(group => ({ group, owner: profile.id, origin: 'profile' })),
    ...state.globals.map(group => ({ group, owner: 'global', origin: 'global' })),
  ].sort((a, b) => Number(b.group.pinned) - Number(a.group.pinned));
  const prompt = { ...state.settings, ...profile?.prompt };
  const active = [];
  const inactive = [];
  for (const item of groups) {
    const { group, owner } = item;
    for (const rule of group.rules) {
      const entry = { ...item, rule, key: `${owner}/${group.id}/${rule.id}` };
      const enabled = group.enabled && rule.enabled && (group.scope !== 'phase' || group.phaseId === phase?.id);
      (enabled ? active : inactive).push(entry);
    }
  }
  active.sort(compare);
  const buckets = new Map();
  for (const entry of active) {
    for (const [key, choice] of decisions(entry.rule)) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push({ entry, choice });
    }
  }
  const conflicts = [];
  const excluded = new Set();
  for (const [key, members] of buckets) {
    const choices = [...new Set(members.map(item => item.choice))];
    if (choices.length < 2) continue;
    const hard = members.some(({ entry }) => entry.rule.severity === 'hard');
    const signature = members.map(({ entry, choice }) => JSON.stringify([entry.key, entry.group.version, entry.rule.updatedAt, choice])).sort().join('\n');
    const approval = session.approvals.find(item => item.key === key && item.signature === signature && choices.includes(item.choice));
    const winner = approval?.choice ?? (hard ? null : choices[0]);
    if (winner !== null) for (const { entry, choice } of members) if (choice !== winner) excluded.add(entry.key);
    conflicts.push({ key, members, choices, hard, signature, winner });
  }
  const effective = active.filter(entry => !excluded.has(entry.key));
  for (const conflict of conflicts) {
    if (conflict.hard && conflict.winner !== null
      && !conflict.members.some(({ choice, entry }) => choice === conflict.winner && !excluded.has(entry.key))) {
      conflict.winner = null;
      conflict.inconsistent = true;
    }
  }
  return { session, profile, phases, phase, groups, prompt, active, inactive, effective, conflicts };
}

export const OPEN = '[BRUCE ACTIVE CONSTRAINTS]';
export const CLOSE = '[/BRUCE ACTIVE CONSTRAINTS]';
const sectionLabels = { hard: 'HARD', soft: 'SOFT', informational: 'INFORMATIONAL' };

function blockFor(entries, phase) {
  const lines = [OPEN];
  if (phase) lines.push(`Current phase: ${phase.name}`);
  if (phase?.description) lines.push(`Phase instructions: ${phase.description}`);
  if (entries.length) {
    for (const severity of SEVERITIES) {
      const section = entries.filter(entry => entry.rule.severity === severity);
      if (section.length) lines.push('', `${sectionLabels[severity]}:`, ...section.map(entry => `- ${entry.group.keyword}: ${entry.rule.description}`));
    }
  }
  lines.push(CLOSE);
  return lines.join('\n');
}

function relevance({ group, rule }, text, at) {
  const lower = text.toLowerCase();
  const explicit = new RegExp(`(?:^|[^a-z0-9_-])${group.keyword.toLowerCase()}(?:[^a-z0-9_-]|$)`).test(lower);
  const words = rule.description.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? [];
  const ignored = ['never', 'always', 'should', 'must', 'only', 'avoid', 'with', 'from', 'that', 'this', 'when', 'into', 'where'];
  const relevant = words.some(word => !ignored.includes(word) && new RegExp(`\\b${word}\\b`).test(lower));
  const recent = rule.updatedAt && at - Date.parse(rule.updatedAt) <= 7 * 86400000;
  return 8 * Number(group.scope === 'phase') + 4 * Number(Boolean(recent)) + 2 * Number(explicit) + Number(relevant);
}

export function prepare(message, context, previous, at = Date.now()) {
  const known = previous && message === previous.text;
  const original = known ? previous.original : message;
  const unchanged = { original, text: original, block: '', included: [], omitted: 0 };
  const issue = (error, guard = context.prompt.guard) => ({ ...unchanged, error, blocked: guard });
  const { mode, budget } = context.prompt;
  if (mode === 'off') return unchanged;
  if (original.split('\n').some(line => [OPEN, CLOSE].includes(line.trim()))) {
    return issue('The draft already contains a BRUCE marker. Remove the old block before preparing an updated prompt.', true);
  }
  if (context.conflicts.some(conflict => conflict.hard && conflict.winner === null)) {
    return issue('Resolve the conflicting hard constraints before anchoring this prompt.');
  }
  if (context.effective.some(({ rule }) => rule.description.split('\n').some(line => [OPEN, CLOSE].includes(line.trim())))
    || [context.phase?.name, context.phase?.description].some(value => value?.split('\n').some(line => [OPEN, CLOSE].includes(line.trim())))) {
    return issue('An active rule or phase contains a reserved BRUCE marker. Edit it before preparing a prompt.');
  }
  const hard = context.effective.filter(entry => entry.rule.severity === 'hard');
  const lower = mode === 'hard' ? [] : context.effective.filter(entry => entry.rule.severity !== 'hard')
    .map(entry => ({ entry, score: mode === 'all' ? 1 : relevance(entry, original, at) }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score).map(item => item.entry);
  const chosen = [];
  const anchored = [];
  const seen = new Set();
  let omitted = 0;
  for (const entry of [...hard, ...lower]) {
    const normalized = normalize(entry.rule.description);
    if (!seen.has(normalized)) {
      if (blockFor([...chosen, entry], context.phase).length > budget) {
        if (entry.rule.severity === 'hard') return issue('The hard rules exceed the prompt budget. Increase it or narrow the active rules.');
        omitted++;
        continue;
      }
      seen.add(normalized);
      chosen.push(entry);
    }
    anchored.push(entry.key);
  }
  if (!chosen.length && !context.phase) return { ...unchanged, omitted };
  const block = blockFor(chosen, context.phase);
  if (block.length > budget) return issue('The active phase exceeds the prompt budget. Increase it or shorten the phase instructions.');
  return { original, text: original ? `${original}\n\n${block}` : block, block, included: anchored, omitted };
}

const instruction = /\b(?:never|always|must(?: not)?|do not|only use|avoid|restrict|strictly|require)\b/i;
export function suggest(text, manual = false) {
  const matches = text.slice(0, 4000).split(/\r?\n|(?<=[.!?])\s+/)
    .map(item => item.trim().replace(/^[-*]\s+/, '')).filter(item => item && (manual || instruction.test(item))).slice(0, 5);
  return matches.map(description => {
    const keyword = /\borm\b/i.test(description) ? 'NO-ORM'
      : /\b(developers?|students?)\b/i.test(description) ? 'DEVELOPERS'
        : /\b(secrets?|credentials?|auth(?:entication)?|sanitize|validate.*inputs?)\b/i.test(description) ? 'SECURITY'
          : /\bdependencies\b/i.test(description) ? 'ZERO-DEPS'
            : /\b(privacy|personal data|tracking)\b/i.test(description) ? 'PRIVACY' : 'CONSTRAINT';
    return { keyword, description: description.slice(0, 420) };
  });
}

export function correction(results) {
  const items = results.filter(result => result.status === 'VIOLATED' && !result.disposition);
  return items.length ? [
    'Revise your previous response to address these BRUCE findings:',
    ...items.map(item => `- ${item.keyword}: ${item.description} (${item.reason})`),
    'Preserve the rest of the answer and explain any constraint you cannot satisfy.',
  ].join('\n') : '';
}
