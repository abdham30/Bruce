import { isSessionKey, migrate } from './core/model.js';
import { applyAction, migrateDraft, snapshot, STORAGE } from './core/store.js';

let queue = Promise.resolve();
const serial = task => {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
};

function supported(sender) {
  return sender.id === chrome.runtime.id && sender.frameId === 0
    && Number.isInteger(sender.tab?.id) && /^https:\/\/chatgpt\.com\//.test(sender.url ?? '');
}

async function persist(state) {
  if (new TextEncoder().encode(JSON.stringify(state)).length > 9_000_000) {
    throw new Error('BRUCE storage is nearly full. Clear older compliance history or delete unused profiles.');
  }
  await chrome.storage.local.set({ [STORAGE]: state });
}

async function process(message, sender) {
  if (!isSessionKey(message.key)) throw new Error('This ChatGPT page does not have a supported conversation.');
  const routingKey = `bruce-tab-${sender.tab.id}`;
  const previous = (await chrome.storage.session.get(routingKey))[routingKey];
  const { [STORAGE]: stored } = await chrome.storage.local.get(STORAGE);
  if (message.type === 'change' && message.action?.type === 'reset') {
    if (stored?.schemaVersion !== 1) {
      const state = migrate(undefined);
      await persist(state);
      return snapshot(state, message.key);
    }
  }
  const state = migrate(stored);
  if (message.type === 'open') {
    const changed = message.from && previous === message.from && migrateDraft(state, message.from, message.key);
    if (changed || (stored && stored.schemaVersion !== state.schemaVersion)) await persist(state);
    if (previous !== message.key) await chrome.storage.session.set({ [routingKey]: message.key });
    return snapshot(state, message.key);
  }
  if (message.type !== 'change') throw new Error('Unknown message.');
  if (previous !== message.key) throw new Error('The conversation changed before this action completed.');
  if (message.epoch !== state.epoch) throw new Error('BRUCE data was reset. Reopen the conversation.');
  const revision = state.revision;
  const next = applyAction(state, message.key, message.action, message.revision);
  if (next.revision !== revision) await persist(next);
  return snapshot(next, message.key);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.namespace !== 'bruce' || !supported(sender)) return false;
  serial(() => process(message, sender)).then(
    value => respond({ value }), error => respond({ error: error.message }),
  );
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  serial(() => chrome.storage.session.remove(`bruce-tab-${tabId}`)).catch(() => {});
});

chrome.action.onClicked.addListener(async tab => {
  try { await chrome.tabs.sendMessage(tab.id, { namespace: 'bruce', type: 'toggle' }, { frameId: 0 }); }
  catch { /* The toolbar remains harmless on pages without a content script. */ }
});
