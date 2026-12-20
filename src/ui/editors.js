import { LIMIT, MODES, SCOPES, SEVERITIES, id } from '../core/model.js';
import { suggest } from '../core/engine.js';
import { validationTypes } from '../core/validation.js';
import { h, button, check, input, label, lineList, select, textarea } from './dom.js';

export const names = {
  global: 'Global', project: 'Project', conversation: 'Conversation', phase: 'Phase', turn: 'Single turn',
  off: 'Off', adaptive: 'Adaptive', all: 'All active constraints',
  informational: 'Informational', manual: 'Manual review', 'required-text': 'Required text',
  'forbidden-text': 'Forbidden text', pattern: 'Regular expression', 'required-headings': 'Required Markdown headings',
  'forbidden-imports': 'Forbidden imports', 'forbidden-dependencies': 'Forbidden dependencies',
  structure: 'Required code block languages', custom: 'Custom pattern',
};
export const name = value => names[value] ?? (value[0]?.toUpperCase() + value.slice(1));
export const modeName = mode => mode === 'hard' ? 'Hard constraints only' : name(mode);
const options = values => values.map(value => [value, name(value)]);

function ruleEditor(rule, remove) {
  const description = textarea(rule.description, { rows: 2, required: true, maxlength: 420, placeholder: 'State one rule in plain language' });
  const severity = select(options(SEVERITIES), rule.severity);
  const enabled = check('Enabled', rule.enabled);
  const config = rule.validationConfig ?? {};
  const type = select(options(validationTypes), rule.validationType ?? 'manual');
  const values = textarea((config.values ?? []).join('\n'), { rows: 2 });
  const pattern = input(config.pattern ?? '', { maxlength: 120, placeholder: '^Example: [a-z]{2,10}$' });
  const direction = select([['require', 'Must match'], ['forbid', 'Must not match']], config.match ?? 'require');
  const sensitive = check('Withhold matched text and require manual review if no match', config.sensitive);
  const key = input(rule.conflictKey ?? '', { maxlength: 60, placeholder: 'runtime' });
  const choice = input(rule.choice ?? '', { maxlength: 60, placeholder: 'browser' });
  const examples = textarea((rule.examples ?? []).join('\n'), { rows: 2 });
  const valuesField = label('Check values, one per line', values);
  const patternField = h('div', {}, label('Pattern', pattern, 'Use anchors, character classes and at most one bounded repeat up to 32.'), label('Match direction', direction));
  const refresh = () => {
    const regex = type.value === 'pattern' || type.value === 'custom';
    patternField.hidden = !regex;
    valuesField.hidden = regex || type.value === 'manual';
  };
  type.addEventListener('change', refresh);
  refresh();
  const advanced = h('details', {}, h('summary', {}, 'Validation and conflict options'),
    label('Validation', type), valuesField, patternField, sensitive.node,
    label('Conflict key', key, 'Use a shared key and different choices to flag mutually exclusive rules.'),
    label('Choice', choice), label('Examples, one per line', examples));
  const node = h('fieldset', { class: 'rule' },
    h('legend', {}, 'Rule'),
    label('Instruction', description),
    h('div', { class: 'split' }, label('Severity', severity), enabled.node),
    advanced,
    button('Remove rule', remove, { class: 'text danger' }));
  return {
    node, description, value: () => ({
      ...rule, description: description.value, severity: severity.value, enabled: enabled.control.checked,
      validationType: type.value, validationConfig: {
        values: lineList(values.value), pattern: pattern.value, match: direction.value, sensitive: sensitive.control.checked,
      },
      conflictKey: key.value, choice: choice.value, examples: lineList(examples.value),
    }),
  };
}

export function groupEditor(context, source, initial = {}, duplicate = false) {
  const existing = source?.group;
  const start = existing ?? initial;
  const defaultSeverity = context.profile?.defaultSeverity ?? 'hard';
  const keyword = input(start.keyword ?? '', { required: true, maxlength: 26, pattern: '[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,25}', placeholder: 'SECURITY' });
  const title = input(start.name ?? '', { maxlength: 80, placeholder: 'Optional display name' });
  const scope = select(options(SCOPES), start.scope ?? 'conversation');
  const phase = select([['', 'Choose a phase'], ...context.phases.map(item => [item.id, item.name])], start.phaseId ?? context.phase?.id ?? '');
  const phaseLabel = label('Phase', phase);
  const reusable = check('Save in this project’s phase template', source?.origin === 'profile' && existing?.scope === 'phase');
  const pinned = check('Pin this chip', start.pinned);
  const enabled = check('Enable group', start.enabled ?? true);
  const rules = [];
  const ruleList = h('div', {});
  const natural = textarea('', { rows: 2, placeholder: 'Do not use any ORM.' });
  let addButton;
  function add(data = {}) {
    if (rules.length >= LIMIT.rules) return;
    const editor = ruleEditor({ id: id(), severity: defaultSeverity, enabled: true, ...data }, () => {
      rules.splice(rules.indexOf(editor), 1);
      editor.node.remove();
      addButton.disabled = false;
      addButton.focus();
    });
    rules.push(editor);
    ruleList.append(editor.node);
    if (addButton) addButton.disabled = rules.length >= LIMIT.rules;
    return editor;
  }
  const snippets = h('details', {}, h('summary', {}, 'Capture plain-language instructions'), label('Instructions', natural),
    button('Suggest keyword and rules', () => {
      const suggestions = suggest(natural.value, true);
      if (!suggestions.length) return;
      if (!keyword.value) keyword.value = suggestions[0].keyword;
      if (rules.length === 1 && !rules[0].description.value.trim()) rules[0].description.value = suggestions.shift().description;
      for (const item of suggestions) add({ description: item.description });
      natural.value = '';
    }, { class: 'secondary' }));
  for (const rule of start.rules ?? []) add(duplicate ? { ...rule, id: id() } : rule);
  if (!rules.length) add();
  addButton = button('Add rule', () => add()?.description.focus(), { class: 'secondary', disabled: rules.length >= LIMIT.rules });
  const refresh = () => {
    phaseLabel.hidden = scope.value !== 'phase';
    reusable.node.hidden = scope.value !== 'phase' || !context.profile;
  };
  scope.addEventListener('change', refresh);
  refresh();
  const node = h('div', {}, snippets, label('Keyword', keyword), label('Name', title), label('Scope', scope),
    phaseLabel, reusable.node, h('div', { class: 'inline' }, enabled.node, pinned.node), ruleList, addButton);
  return {
    node, field: keyword,
    value() {
      const origin = scope.value === 'global' ? 'global' : scope.value === 'project' || (scope.value === 'phase' && reusable.control.checked) ? 'profile' : 'session';
      if (origin === 'profile' && !context.profile) throw new Error('Attach a project before saving a project constraint.');
      return {
        type: 'group-save', origin, profileId: context.profile?.id,
        source: existing && !duplicate ? { id: existing.id, origin: source.origin, profileId: context.profile?.id } : undefined,
        group: {
          keyword: keyword.value.trim(), name: title.value.trim() || keyword.value.trim().toUpperCase(),
          scope: scope.value, phaseId: phase.value, pinned: pinned.control.checked, enabled: enabled.control.checked,
          rules: rules.map(editor => editor.value()),
        },
      };
    },
  };
}

export function phaseEditor(existing, reusable = false) {
  const title = input(existing?.name ?? '', { required: true, maxlength: 65 });
  const description = textarea(existing?.description ?? '', { rows: 3, maxlength: 420 });
  const criteria = textarea(existing?.criteria ?? '', { rows: 3, maxlength: 420 });
  return {
    field: title, node: h('div', {}, label('Name', title), label('Phase instructions', description), label('Completion criteria', criteria)),
    value: () => ({
      type: 'phase-save', id: existing?.id, origin: reusable ? 'profile' : 'session',
      phase: { name: title.value, description: description.value, criteria: criteria.value },
    }),
  };
}

function preferences(prompt) {
  const mode = select(MODES.map(value => [value, modeName(value)]), prompt.mode);
  const budget = input(prompt.budget, { type: 'number', min: 200, max: 12000, required: true });
  const suggestions = check('Suggest constraints from new user messages', prompt.suggestions);
  const guard = check('Block BRUCE preparation on configuration conflicts', prompt.guard);
  return {
    node: h('div', {}, label('Preparation mode', mode), label('Block budget in characters', budget), suggestions.node, guard.node),
    value: () => ({ mode: mode.value, budget: Number(budget.value), suggestions: suggestions.control.checked, guard: guard.control.checked }),
  };
}

export function projectEditor(profile, settings) {
  const title = input(profile?.name ?? '', { required: true, maxlength: 80 });
  const severity = select(options(SEVERITIES), profile?.defaultSeverity ?? 'hard');
  const prompt = preferences(profile?.prompt ?? settings);
  return {
    field: title, node: h('div', {}, label('Project name', title), label('Default severity', severity), prompt.node),
    value: () => ({
      type: 'project-save', id: profile?.id,
      profile: { name: title.value, defaultSeverity: severity.value, prompt: prompt.value() },
    }),
  };
}

export function settingsEditor(settings) {
  const side = select(options(['left', 'right']), settings.side);
  const theme = select(options(['system', 'light', 'dark']), settings.theme);
  const retention = input(settings.retention, { type: 'number', min: 1, max: 40, required: true });
  const inputLimit = input(settings.inputLimit, { type: 'number', min: 2000, max: 60000, required: true });
  const evidenceLimit = input(settings.evidenceLimit, { type: 'number', min: 32, max: 240, required: true });
  const prompt = preferences(settings);
  return {
    field: side, node: h('div', {}, label('Sidebar position', side), label('Theme', theme),
      h('h3', {}, 'Default prompt preferences'), h('p', { class: 'muted' }, 'Attached projects use their own prompt preferences.'),
      prompt.node, h('h3', {}, 'Local history and validation'),
      label('Entries per history', retention), label('Response characters to check', inputLimit), label('Characters per evidence excerpt', evidenceLimit)),
    value: () => ({
      type: 'settings', settings: {
        side: side.value, theme: theme.value, retention: Number(retention.value),
        inputLimit: Number(inputLimit.value), evidenceLimit: Number(evidenceLimit.value), ...prompt.value(),
      },
    }),
  };
}
