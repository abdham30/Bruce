import { LIMIT, STATUSES } from '../core/model.js';
import { correction } from '../core/engine.js';
import { h, button, input, label, select, textarea } from './dom.js';
import { groupEditor, phaseEditor, projectEditor, settingsEditor, name, modeName } from './editors.js';

const minor = (text, fn, attrs) => button(text, fn, { class: 'secondary', ...attrs });
const textButton = (text, fn, attrs) => button(text, fn, { class: 'text', ...attrs });
const icon = (text, title, fn) => button(text, fn, { class: 'icon', title, 'aria-label': title });
const para = text => h('p', { class: 'muted' }, text);
const badge = (text, kind = '') => h('span', { class: `badge ${kind}` }, text);
const section = (title, control) => h('div', { class: 'section' }, h('h2', {}, title), control);
const severity = value => badge(name(value), value);

export function createSidebar(actions) {
  const host = h('div', { id: 'bruce-extension' });
  const shadow = host.attachShadow({ mode: 'closed' });
  const css = h('link', { rel: 'stylesheet', href: chrome.runtime.getURL('src/ui/sidebar.css') });
  const app = h('div', { class: 'app', hidden: true });
  const launcher = button('B', expand, {
    class: 'launcher', title: 'Expand BRUCE', 'aria-label': 'Expand BRUCE', hidden: true,
  });
  const alert = h('div', { class: 'notice', role: 'status', 'aria-live': 'polite', hidden: true });
  const body = h('div', { class: 'body' });
  const head = h('div', {});
  const nav = h('nav', { class: 'tabs', 'aria-label': 'BRUCE views' });
  const footer = h('footer', {});
  const close = icon('×', 'Hide BRUCE', () => actions.display({ hidden: true }));
  const grip = h('div', {
    class: 'grip', role: 'separator', tabindex: 0, 'aria-label': 'Sidebar width',
    'aria-orientation': 'vertical', 'aria-valuemin': 280, 'aria-valuemax': 540,
  });
  app.append(grip, head, nav, alert, body, footer);
  shadow.append(css, launcher, app);
  const root = document.documentElement;
  root.append(host);

  let data, view = 'Constraints', sheet = null, contextKey, drag, focusAfter, yieldedToComposer = false;
  const go = next => { view = next; sheet = null; renderBody(true); };
  const back = () => {
    sheet = null;
    renderBody();
    const target = [...body.querySelectorAll('button'), ...nav.querySelectorAll('button')].find(node => node.textContent === focusAfter);
    (target ?? body.querySelector('button'))?.focus();
  };

  function notice(message, level = 'info') {
    alert.textContent = message;
    alert.hidden = !message;
    alert.dataset.level = level;
  }

  function resizePanel(width) {
    app.style.setProperty('--width', `${width}px`);
    root.style.setProperty('--bruce-dock-space', `${width + 24}px`);
    grip.setAttribute('aria-valuenow', width);
  }

  function expand() {
    if (yieldedToComposer) {
      yieldedToComposer = false;
      if (!data.state.settings.collapsed) {
        render(data);
        footer.querySelector('button')?.focus();
        return;
      }
    }
    actions.display({ collapsed: false, hidden: false });
  }

  function makeRoom(bounds) {
    if (!bounds || app.hidden) return;
    const panel = app.getBoundingClientRect();
    if (bounds.left >= panel.right || bounds.right <= panel.left || bounds.top >= panel.bottom || bounds.bottom <= panel.top) return;
    yieldedToComposer = true;
    render(data);
  }

  async function commit(action, revision = data.state.revision) {
    try { await actions.commit(action, revision); return true; }
    catch (error) { notice(error.message, 'error'); return false; }
  }

  function open(title, content, field) {
    if (!sheet) focusAfter = shadow.activeElement?.textContent;
    sheet = h('section', { class: 'sheet', 'aria-label': title },
      h('div', { class: 'sheet-title' }, icon('←', 'Back to ' + view, back), h('h2', { tabindex: '-1' }, title)), content);
    renderBody(true);
    (field ?? sheet.querySelector('h2')).focus();
  }

  function form(title, editor, submitLabel = 'Save') {
    if (!sheet) focusAfter = shadow.activeElement?.textContent;
    const revision = data.state.revision;
    const submit = h('button', { type: 'submit', class: 'primary' }, submitLabel);
    const node = h('form', {}, editor.node, h('div', { class: 'form-actions' }, minor('Cancel', back), submit));
    node.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        if (await commit(editor.value(), revision) && sheet?.contains(node)) back();
      } catch (error) {
        notice(error.message, 'error');
      } finally { submit.disabled = false; }
    });
    open(title, node, editor.field);
  }

  function confirm(title, message, action, caption = 'Delete') {
    const revision = data.state.revision;
    open(title, h('div', {}, para(message), h('div', { class: 'form-actions' }, minor('Cancel', back),
      button(caption, async () => { if (await commit(action, revision)) back(); }, { class: 'danger-button' }))));
  }

  function listHistory(items) {
    return items.length ? items.map(item => h('details', { class: 'record' },
      h('summary', {}, `${item.action} ${item.keyword} · v${item.version}`),
      h('time', { datetime: item.at }, new Date(item.at).toLocaleString()),
      item.previousKeyword && para(`Previous keyword: ${item.previousKeyword}`),
      item.changes.map(change => h('div', { class: 'history-item' },
        h('strong', {}, change.action), change.before && para(`Before: ${change.before}`),
        change.after && para(`${change.after} · ${name(change.severity)} · ${change.enabled ? 'Enabled' : 'Disabled'}`)))))
      : [para('No changes recorded.')];
  }

  const scopeText = item => item.group.scope === 'phase'
    ? data.context.phases.find(phase => phase.id === item.group.phaseId)?.name ?? 'Unavailable phase'
    : name(item.group.scope);
  const originFor = item => ({ origin: item.origin, profileId: data.context.profile?.id, id: item.group.id });
  const historyFor = () => [...data.context.session.history, ...(data.context.profile?.history ?? []), ...data.state.history]
    .sort((a, b) => b.at.localeCompare(a.at));
  function inspect(item) {
    const { group } = item;
    const latest = data.context.session.turns[0];
    const history = historyFor().filter(entry => entry.id === group.id);
    const rules = group.rules.map(rule => {
      const key = `${item.owner}/${group.id}/${rule.id}`;
      const active = data.context.active.some(entry => entry.key === key);
      const result = latest?.results.find(entry => entry.key === key);
      return h('li', {}, h('div', { class: 'inline' }, severity(rule.severity), !active ? badge('Inactive') : badge(result?.status ?? 'Unchecked'),
        active && result?.anchored && badge('Anchored', 'passed')), h('p', {}, rule.description),
      h('small', {}, name(rule.validationType)), rule.examples.length > 0 && h('ul', {}, rule.examples.map(example => h('li', {}, example))));
    });
    const move = async step => {
      if (await commit({ type: 'group-move', ...originFor(item), step })) {
        const next = data.context.groups.find(candidate => candidate.group.id === group.id && candidate.owner === item.owner);
        if (next) inspect(next);
      }
    };
    open(group.keyword, h('div', {}, h('div', { class: 'inline' }, badge(scopeText(item)), group.pinned && badge('Pinned'),
      !group.enabled && badge('Disabled')), para(group.name), h('ol', { class: 'rule-read' }, rules),
    h('div', { class: 'inline actions' },
      minor('Edit group', () => form('Edit ' + group.keyword, groupEditor(data.context, item))),
      minor('Duplicate', () => form('Duplicate ' + group.keyword, groupEditor(data.context, item, {}, true))),
      icon('↑', 'Move chip up', () => move(-1)), icon('↓', 'Move chip down', () => move(1)),
      textButton('Delete', () => confirm('Delete ' + group.keyword, 'This will remove the constraint from its selected scope.', { type: 'group-delete', ...originFor(item) }), { class: 'text danger' })),
    section('Modification history'), listHistory(history)));
  }

  function showConflicts() {
    const cards = data.context.conflicts.map(conflict => {
      const selected = select(conflict.choices, conflict.winner ?? conflict.choices[0], { 'aria-label': 'Choice to approve' });
      const choices = conflict.members.map(({ entry, choice }) => h('li', {},
        h('strong', {}, `${entry.group.keyword} · ${scopeText(entry)} · ${choice}`), para(entry.rule.description)));
      return h('article', { class: 'record' }, h('h3', {}, conflict.key.split(':').slice(1).join(':')),
        para(conflict.inconsistent ? 'This approval conflicts with another selected choice.'
          : conflict.winner ? `Selected choice: ${conflict.winner}` : 'Approval required before this rule set can be anchored.'),
        h('ul', { class: 'rule-read' }, choices),
        conflict.hard && h('div', { class: 'inline' }, selected, minor('Approve choice', async () => {
          if (await commit({ type: 'approve-conflict', key: conflict.key, signature: conflict.signature, choice: selected.value })) showConflicts();
        })));
    });
    open('Rule conflicts', h('div', {}, para('An approval applies to this conversation and these versions of the rules.'), cards));
  }

  function constraints() {
    const context = data.context;
    const enabled = item => context.active.some(entry => entry.group === item.group);
    const chips = state => h('div', { class: 'chips' }, context.groups.filter(item => enabled(item) === state)
      .map(item => button(item.group.keyword, () => inspect(item), {
        class: `chip ${state ? '' : 'inactive'}`, title: `${item.group.name} · ${scopeText(item)}`,
        'data-pinned': item.group.pinned ? 'true' : undefined,
      })));
    const suggestions = data.suggestions?.length ? h('div', { class: 'suggestions' }, h('div', { class: 'inline' },
      h('h3', {}, 'Suggested constraints'), textButton('Dismiss all', () => actions.dismiss())),
    data.suggestions.map(item => h('div', { class: 'suggestion' }, para(item.description),
      minor('Review ' + item.keyword, () => form('Review suggestion', groupEditor(context, null, {
        keyword: item.keyword, rules: [{ description: item.description }],
      })))))) : null;
    const activeChips = chips(true);
    const inactiveChips = chips(false);
    return h('div', {},
      section('Active constraints', minor('+ Add', () => form('Add constraint', groupEditor(context)), { 'aria-label': 'Add constraint' })),
      activeChips.childElementCount ? activeChips : para('Add a constraint to carry its rules across turns.'),
      inactiveChips.childElementCount ? h('details', { class: 'inactive-list' }, h('summary', {}, `Inactive constraints (${inactiveChips.childElementCount})`), inactiveChips) : null,
      context.conflicts.length > 0 && h('div', { class: 'conflict' }, minor(`Review conflicts (${context.conflicts.length})`, showConflicts)),
      suggestions, section('Recent changes'),
      listHistory(historyFor().slice(0, 4)));
  }

  function phaseList(phases, reusable) {
    const origin = reusable ? 'profile' : 'session';
    return phases.map((phase, index) => {
      const ref = { id: phase.id, origin };
      const status = !reusable && select(STATUSES.map(value => [value, name(value)]), phase.status, { 'aria-label': `Status for ${phase.name}` });
      if (status) status.addEventListener('change', () => commit({ type: 'phase-status', ...ref, status: status.value }).then(ok => {
        if (!ok) status.value = phase.status;
      }));
      return h('article', { class: 'phase', 'data-active': phase.status === 'active' ? 'true' : undefined },
        h('div', { class: 'phase-title' }, h('span', { class: 'phase-number' }, String(index + 1)), h('h3', {}, phase.name), status),
        phase.description && para(phase.description),
        phase.criteria && h('details', {}, h('summary', {}, 'Completion criteria'), para(phase.criteria)),
        h('div', { class: 'inline actions' }, textButton('Edit', () => form('Edit phase', phaseEditor(phase, reusable))),
          icon('↑', 'Move phase up', async () => { if (await commit({ type: 'phase-move', ...ref, step: -1 }) && reusable) projectPhases(); }),
          icon('↓', 'Move phase down', async () => { if (await commit({ type: 'phase-move', ...ref, step: 1 }) && reusable) projectPhases(); }),
          (reusable || data.context.session.phases.some(item => item.id === phase.id)) && textButton('Delete', () => confirm(
            'Delete phase', `Remove “${phase.name}” from this ${reusable ? 'project' : 'conversation'}?`, { type: 'phase-delete', ...ref },
          ), { class: 'text danger' })));
    });
  }

  function projectPhases() {
    const profile = data.context.profile;
    if (!profile) return;
    open('Project phase templates', h('div', {},
      minor('Add project phase', () => form('Add project phase', phaseEditor(null, true))),
      profile.phases.length ? phaseList(profile.phases, true) : para('Add reusable phases for conversations attached to this project.')));
  }

  function workflows() {
    const context = data.context;
    return h('div', {}, section('Conversation phases', minor('+ Add', () => form('Add phase', phaseEditor(null)), { 'aria-label': 'Add phase' })),
      context.phases.length ? phaseList(context.phases, false) : para('Add phases to change which instructions apply as work progresses.'),
      context.profile && h('div', {}, section('Project templates'), minor('Manage project phases', projectPhases)));
  }

  function findings(turn) {
    const jump = () => actions.jump(turn.nodeId);
    const correct = () => preview(correction(turn.results));
    const rows = turn.results.map(result => h('details', { class: 'finding' },
      h('summary', {}, h('span', {}, result.keyword), badge(result.status, result.status === 'VIOLATED' ? 'violated' : result.status === 'PASSED' ? 'passed' : '')),
      h('p', {}, result.description), para(result.reason),
      result.anchored && badge('Anchored', 'passed'),
      result.disposition && badge(result.disposition === 'approved' ? 'Approved exception' : 'Dismissed'),
      result.line && para(`${result.code ? 'Code block' : 'Response text'} line ${result.line}`),
      result.excerpt && h('pre', { class: 'excerpt' }, result.excerpt),
      result.status === 'VIOLATED' && h('div', { class: 'inline actions' },
        ...(result.disposition ? [['Reopen', '']] : [['Dismiss', 'dismissed'], ['Approve exception', 'approved']]).map(([caption, value]) =>
          textButton(caption, async () => {
            if (await commit({ type: 'disposition', turnId: turn.id, key: result.key, value })) {
              const next = data.context.session.turns.find(item => item.id === turn.id);
              if (next) findings(next);
            }
          })))));
    open('Turn checks', h('div', {}, para(new Date(turn.at).toLocaleString()), h('div', { class: 'inline actions' },
      turn.nodeId && minor('Find response', jump), correction(turn.results) && minor('Prepare corrective prompt', correct)),
    rows.length ? rows : para('There were no applicable rules for this response.')));
  }
  function checks() {
    const { turns } = data.context.session;
    return h('div', {}, section('Compliance', minor('Check latest response', actions.review)),
      para('Checks cover supported patterns. Review semantic instructions manually.'),
      turns.length ? turns.map(turn => {
        const violations = turn.results.filter(item => item.status === 'VIOLATED' && !item.disposition).length;
        const anchored = turn.results.filter(item => item.anchored).length;
        return button(h('span', { class: 'turn-summary' }, h('span', {}, new Date(turn.at).toLocaleString()),
          badge(violations ? `${violations} flagged` : 'No open findings', violations ? 'violated' : ''),
          anchored ? badge(`${anchored} anchored`, 'passed') : null), () => findings(turn), { class: 'turn-button' });
      }) : para('Completed turns with active constraints will appear here.'),
      turns.length > 0 && textButton('Clear compliance history', () => confirm('Clear compliance history',
        'Remove all stored checks and excerpts for this conversation?', { type: 'clear-compliance' }, 'Clear')));
  }

  function settings() {
    open('Settings', h('div', {}, section('Appearance and behavior'),
      minor('Edit settings', () => form('Edit settings', settingsEditor(data.state.settings))),
      section('Local data'), h('div', { class: 'vertical' },
        minor('Delete current conversation data', () => confirm('Delete conversation data', 'Remove its local rules, phase state and compliance history.', { type: 'delete-session' })),
        textButton('Reset BRUCE data', () => confirm('Reset BRUCE data', 'Delete all BRUCE settings, rules, projects and history from this browser profile.', { type: 'reset' }, 'Reset'), { class: 'text danger' }))));
  }

  function projects() {
    const profile = data.context.profile;
    const attach = select([['', 'None'], ...data.state.profiles.map(project => [project.id, project.name])], profile?.id ?? '');
    const file = input(undefined, { type: 'file', accept: '.json,application/json' });
    file.addEventListener('change', async () => {
      const selected = file.files[0];
      if (!selected) return;
      const revision = data.state.revision;
      try {
        if (selected.size > LIMIT.importBytes) throw new Error('Project files must be 220 KB or smaller.');
        if (await commit({ type: 'project-import', text: await selected.text() }, revision)) projects();
      } catch (error) { notice(error.message, 'error'); }
      file.value = '';
    });
    open('Projects', h('div', {}, label('Project for this conversation', attach),
      minor('Attach selected project', async () => {
        if (await commit({ type: 'project-attach', id: attach.value })) projects();
      }), section('Manage profiles'), h('div', { class: 'inline actions' },
        minor('New profile', () => form('New project', projectEditor(null, data.state.settings))),
        profile && minor('Edit profile', () => form('Edit project', projectEditor(profile, data.state.settings))),
        profile && minor('Export .bruce.json', () => {
          const { history, ...configuration } = profile;
          const file = new Blob([JSON.stringify(configuration, null, 2) + '\n'], { type: 'application/json' });
          const url = URL.createObjectURL(file);
          h('a', { href: url, download: '.bruce.json' }).click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        })),
      label('Import a project JSON file', file),
      profile && textButton('Delete this project', () => confirm('Delete project',
        `Delete “${profile.name}” and detach it from its conversations?`, { type: 'project-delete', id: profile.id }), { class: 'text danger' })));
  }

  function preview(replacement) {
    const current = actions.preview(replacement);
    const contents = textarea(current.result.text, { rows: 11, readonly: true, 'aria-label': 'Final prompt' });
    open(replacement === undefined ? 'Prompt preview' : 'Corrective prompt', h('div', {},
      current.result.error && h('p', { class: 'error-copy' }, current.result.error),
      current.draft === null && para('ChatGPT’s editor was not detected. You can copy the preview.'),
      replacement !== undefined && current.draft && para('Applying this correction will replace the current draft. Copy it to keep your draft.'),
      current.result.omitted > 0 && para(`${current.result.omitted} optional rules exceeded the block budget.`),
      label('Visible outgoing text', contents),
      h('div', { class: 'form-actions' },
        minor('Copy prompt', () => actions.copy(contents.value), { disabled: current.result.blocked || !contents.value }),
        button('Apply to composer', () => actions.apply(current), { class: 'primary', disabled: Boolean(current.result.error) || current.draft === null || current.result.text === current.draft }))));
  }

  function renderBody(resetScroll = false) {
    if (!data?.context) return;
    if (resetScroll) body.scrollTop = 0;
    if (sheet) {
      nav.hidden = true;
      if (body.firstChild !== sheet) body.replaceChildren(sheet);
      return;
    }
    nav.hidden = false;
    const selected = shadow.activeElement?.textContent;
    const wasTab = nav.contains(shadow.activeElement);
    nav.replaceChildren(...['Constraints', 'Workflow', 'Checks'].map(tab => button(tab, () => go(tab), {
      'aria-current': view === tab ? 'page' : undefined,
    })));
    body.replaceChildren(view === 'Constraints' ? constraints() : view === 'Workflow' ? workflows() : checks());
    if (wasTab) [...nav.children].find(node => node.textContent === selected)?.focus();
  }

  function render(next) {
    data = next;
    const { settings } = data.state;
    if (contextKey !== next.key) {
      contextKey = next.key;
      sheet = null;
      view = 'Constraints';
      yieldedToComposer = false;
      body.scrollTop = 0;
      notice('');
    }
    host.dataset.side = settings.side;
    host.dataset.theme = settings.theme;
    resizePanel(drag?.width ?? settings.width);
    host.hidden = settings.hidden || !next.key;
    const compact = settings.collapsed || yieldedToComposer;
    app.hidden = compact || host.hidden;
    launcher.hidden = !compact || host.hidden;
    host.toggleAttribute('data-docked', !app.hidden);
    if (!next.key) return;
    const counts = next.context.session.turns[0]?.results ?? [];
    const flags = counts.filter(result => result.status === 'VIOLATED' && !result.disposition).length;
    const anchored = counts.filter(result => result.anchored).length;
    const active = shadow.activeElement;
    const headFocus = active && head.contains(active) ? active.getAttribute('aria-label') ?? active.textContent : '';
    head.replaceChildren(h('header', {},
      h('div', { class: 'brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }, 'B'),
        h('div', {}, h('strong', {}, 'BRUCE'), h('span', {}, 'Live Constraint Harness'))),
      h('div', { class: 'inline' }, icon('⚙', 'Settings', settingsMenu), icon('−', 'Collapse BRUCE', () => actions.display({ collapsed: true })), close)),
    h('div', { class: 'context' },
      button(next.context.profile?.name ?? 'No project', projects, { class: 'project-link', title: 'Manage projects' }),
      h('span', { class: 'context-type' }, next.key.includes(':draft:') ? 'New conversation' : 'Conversation'),
      next.context.phase && badge(next.context.phase.name),
      flags > 0 ? badge(`${flags} flagged`, 'violated') : anchored > 0 && badge(`${anchored} anchored`, 'passed')));
    if (headFocus) [...head.querySelectorAll('button')].find(node => (node.getAttribute('aria-label') ?? node.textContent) === headFocus)?.focus();
    if (!footer.childElementCount) {
      footer.append(h('div', { class: 'footer-meta' }), button('Prepare prompt', () => preview(), { class: 'primary' }));
    }
    footer.firstElementChild.replaceChildren(h('span', {}, modeName(next.context.prompt.mode)), h('span', {}, `${next.context.prompt.budget.toLocaleString()} character budget`));
    renderBody();
  }
  function settingsMenu() { settings(); }

  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    grip.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, start: app.getBoundingClientRect().width, width: data.state.settings.width };
  });
  grip.addEventListener('pointermove', event => {
    if (!drag) return;
    const offset = (event.clientX - drag.x) * (data.state.settings.side === 'left' ? 1 : -1);
    drag.width = Math.round(Math.min(540, Math.max(280, drag.start + offset)));
    resizePanel(drag.width);
  });
  grip.addEventListener('lostpointercapture', () => {
    if (!drag) return;
    const width = drag.width;
    drag = null;
    actions.display({ width });
  });
  grip.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const right = event.key === 'ArrowRight';
    const direction = right === (data.state.settings.side === 'left') ? 1 : -1;
    const width = event.key === 'Home' ? 280 : event.key === 'End' ? 540
      : Math.min(540, Math.max(280, data.state.settings.width + direction * 16));
    actions.display({ width });
  });
  shadow.addEventListener('keydown', event => {
    if (event.key === 'Escape' && sheet) { event.stopPropagation(); back(); }
  });

  return {
    render, notice, makeRoom,
    remove() {
      host.remove();
      root.style.removeProperty('--bruce-dock-space');
    },
  };
}
