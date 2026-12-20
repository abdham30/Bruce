import { createChatGPTAdapter, routeFor } from './adapters/chatgpt.js';
import { OPEN, prepare, resolve, suggest } from './core/engine.js';
import { emptyState, id } from './core/model.js';
import { snapshot, STORAGE } from './core/store.js';
import { evaluate } from './core/validation.js';
import { createSidebar } from './ui/sidebar.js';

export function start() {
  if (document.getElementById('bruce-extension')) return;
  let key, ready, context, adapter, prepared, sent, sendIntent;
  let state = emptyState();
  let suggestions = [];
  let sequence = 0;
  let lastUpdate = null;
  let bootDraft = id();
  const closed = new AbortController();
  const { signal } = closed;

  async function send(request) {
    const result = await chrome.runtime.sendMessage({ namespace: 'bruce', ...request });
    if (!result || result.error) throw new Error(result?.error ?? 'The BRUCE data service is unavailable. Refresh the page to reconnect.');
    return result.value;
  }
  function refresh() {
    context = key ? resolve(state, key) : null;
    ui.render({ key, context, state, suggestions });
  }
  function load(next, forKey) {
    if (forKey !== key || next.revision < state.revision) return;
    if (next.epoch !== state.epoch) {
      prepared = sent = sendIntent = undefined;
      suggestions = [];
    }
    state = next;
    refresh();
  }
  async function open(route, transfer = false, newDraft = false) {
    if (newDraft) bootDraft = id();
    const token = window.navigation?.currentEntry?.key || bootDraft;
    const next = route?.key ?? (route ? `chatgpt:draft:${token}` : null);
    if (next === key) return;
    const previous = key;
    const carry = transfer && previous?.startsWith('chatgpt:draft:');
    key = next;
    const attempt = ++sequence;
    state = { ...state, sessions: {} };
    if (!carry) {
      prepared = sent = sendIntent = undefined;
      suggestions = [];
    } else {
      const relocate = item => item.startsWith(previous + '/') ? key + item.slice(previous.length) : item;
      if (prepared) prepared.included = prepared.included.map(relocate);
      for (const turn of new Set([sent, sendIntent])) {
        if (!turn) continue;
        turn.included = turn.included.map(relocate);
        turn.entries = turn.entries.map(entry => ({ ...entry, key: relocate(entry.key) }));
      }
    }
    refresh();
    if (!key) return;
    ready = send({ type: 'open', key, from: carry ? previous : undefined })
      .then(nextState => {
        if (attempt !== sequence) return;
        load(nextState, next);
        if (lastUpdate && lastUpdate.revision > nextState.revision) load(snapshot(lastUpdate, next), next);
      })
      .catch(error => {
        if (attempt === sequence) ui.notice(error.message, 'error');
        return false;
      });
  }

  async function commit(action, revision = state.revision) {
    const current = key;
    const attempt = sequence;
    const epoch = state.epoch;
    await ready;
    if (current !== key || attempt !== sequence) throw new Error('The conversation changed. Reopen BRUCE and try again.');
    const next = await send({ type: 'change', key: current, action, epoch, revision });
    load(next, current);
    ui.notice('');
  }

  const display = settings => commit({ type: 'settings-patch', settings })
    .catch(error => ui.notice(error.message, 'error'));
  function capture() {
    return {
      entries: context.effective,
      included: prepared?.included ?? [],
      block: prepared?.block,
      groups: context.session.groups.filter(group => group.scope === 'turn' && group.enabled && group.rules.some(rule => rule.enabled))
        .map(({ id, version }) => ({ id, version })),
      time: Date.now(),
    };
  }

  function receiveUser(text) {
    const at = sequence;
    const intent = sendIntent;
    const turn = intent && Date.now() - intent.time < 15000 ? intent : capture();
    sendIntent = undefined;
    const marker = text.lastIndexOf(OPEN);
    const plain = value => value.replace(/\u00a0/g, ' ').replace(/\n[ \t]*\n+/g, '\n').trim();
    const current = marker >= 0 && !turn.block ? prepare(text.slice(0, marker).trimEnd(), context) : null;
    const candidate = turn.block ? turn : current;
    const anchored = marker >= 0 && candidate?.block && plain(text.slice(marker)) === plain(candidate.block);
    sent = { ...turn, included: anchored ? candidate.included : [] };
    prepared = undefined;
    if (context.prompt.suggestions) {
      const original = marker >= 0 ? text.slice(0, marker) : text;
      suggestions = suggest(original);
      refresh();
    }
    // Let a new-chat URL commit first so its draft is migrated before consuming.
    const consume = () => {
      if (at !== sequence && sent?.time !== turn.time) return;
      if (sent?.time !== turn.time || !turn.groups.length) return;
      commit({ type: 'consume', groups: turn.groups }).catch(error => ui.notice(error.message, 'error'));
    };
    if (key?.includes(':draft:')) setTimeout(consume, 800);
    else consume();
  }

  async function record(response, manual = false) {
    const before = sequence;
    await ready;
    if (before !== sequence || !context) return;
    const entries = manual ? context.effective : sent?.entries ?? context.effective;
    const anchored = manual ? [] : sent?.included ?? [];
    if (!entries.length && !manual) return;
    const results = evaluate(response.text, entries, state.settings, anchored);
    try {
      await commit({ type: 'response', recheck: manual, turn: { id: response.id, nodeId: response.nodeId, results } });
      if (manual) ui.notice('Latest response checked.');
    } catch (error) { ui.notice(error.message, 'error'); }
  }

  const ui = createSidebar({
    commit, display,
    dismiss: () => { suggestions = []; refresh(); },
    preview(replacement) {
      const draft = adapter.read();
      return { key, draft, replacement, result: prepare(replacement ?? draft ?? '', context, replacement === undefined ? prepared : undefined) };
    },
    apply({ key: forKey, draft, replacement, result }) {
      if (key !== forKey || adapter.read() !== draft) {
        ui.notice('The composer or conversation changed. Open a new preview.', 'error');
        return;
      }
      const next = prepare(replacement ?? draft, context, replacement === undefined ? prepared : undefined);
      if (next.error || next.text !== result.text || next.included.join() !== result.included.join()) {
        ui.notice('The active instructions changed. Open a new preview.', 'error');
        return;
      }
      if (!adapter.write(draft, next.text)) {
        ui.notice('BRUCE could not safely update this editor. Use Copy prompt and paste it into ChatGPT.', 'error');
        return;
      }
      prepared = next;
      ui.notice('Prompt prepared in ChatGPT. Send it when ready.');
      ui.makeRoom(adapter.composerBounds());
    },
    async copy(text) {
      try {
        await navigator.clipboard.writeText(text);
        ui.notice('Prompt copied.');
      } catch { ui.notice('Clipboard access is unavailable. Select and copy the preview text.'); }
    },
    review() {
      const response = adapter.latest();
      if (response) record(response, true);
      else ui.notice('No completed assistant response was found on this page.', 'error');
    },
    jump(nodeId) {
      if (!adapter.reveal(nodeId)) ui.notice('The original response is not visible in this conversation.', 'error');
    },
  });
  const onStore = (changes, area) => {
    if (area !== 'local' || !changes[STORAGE]?.newValue) return;
    lastUpdate = changes[STORAGE].newValue;
    if (key) load(snapshot(lastUpdate, key), key);
  };
  const toolbar = (message, sender) => {
    if (sender.id === chrome.runtime.id && message?.namespace === 'bruce' && message.type === 'toggle' && key) {
      display({ hidden: !state.settings.hidden });
    }
  };
  chrome.storage.onChanged.addListener(onStore);
  chrome.runtime.onMessage.addListener(toolbar);
  open(routeFor(location.href));
  adapter = createChatGPTAdapter({
    route: open, intent: () => { if (context) sendIntent = capture(); },
    regenerate: () => { sendIntent = undefined; },
    user: text => { if (context) receiveUser(text); },
    response: response => record(response),
    limit: () => state.settings.inputLimit,
  });
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    closed.abort();
    chrome.storage.onChanged.removeListener(onStore);
    chrome.runtime.onMessage.removeListener(toolbar);
    adapter.stop();
    ui.remove();
  }, { signal });
}
