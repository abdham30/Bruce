const role = '[data-message-author-role], li[data-message-role], [data-accepted-prompt-id], [data-chatgpt-assistant-response]';
const turn = '[data-testid^="conversation-turn-"], li[data-message-role], [data-turn-key]';
const editorSelector = [
  '#prompt-textarea[contenteditable="true"]', 'textarea#prompt-textarea',
  '[data-composer-markdown][contenteditable="true"][role="textbox"]',
  '#mobile-composer-prompt[contenteditable="true"]', 'textarea#mobile-composer-prompt',
].join(', ');
const sendSelector = 'button[data-testid="send-button"], button[aria-label="Send message"]';
const generatingSelector = 'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], button[aria-label="Stop generating"], button[aria-label="Stop"], [data-is-streaming="true"], [data-message-status="in_progress"]';
const completionSelector = 'button[data-testid="copy-turn-action-button"], button[data-testid="good-response-turn-action-button"], button[data-testid="bad-response-turn-action-button"]';
const regenerateSelector = '[data-testid*="regenerate"], [data-testid*="retry"]';
const safeId = value => /^[a-zA-Z0-9_-]{1,120}$/.test(value ?? '') ? value : '';
const author = node => node.dataset.messageAuthorRole ?? node.dataset.messageRole
  ?? (node.hasAttribute('data-accepted-prompt-id') ? 'user' : 'assistant');
const roleSelector = kind => `[data-message-author-role="${kind}"], li[data-message-role="${kind}"], ${kind === 'user' ? '[data-accepted-prompt-id]' : '[data-chatgpt-assistant-response]'}`;
const hostMessageId = node => safeId(node.dataset.messageId ?? node.dataset.chatgptSearchMessageIds?.trim().split(/\s+/).at(-1)
  ?? (node.matches('li[data-message-role]') ? node.id : ''));
const unfinished = node => node.matches('li[data-message-role]:not([data-message-complete]), [data-chatgpt-assistant-response]:not([data-final-response])');

export function routeFor(url) {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://chatgpt.com') return null;
  const permanent = /^(?:\/g\/([a-zA-Z0-9_-]+))?\/c\/([a-zA-Z0-9_-]{1,96})\/?$/.exec(parsed.pathname);
  if (permanent) return { key: `chatgpt:c:${permanent[2]}`, lane: permanent[1] ?? '' };
  const anonymous = /^\/uc\/([a-zA-Z0-9_-]{1,96})\/?$/.exec(parsed.pathname);
  if (anonymous) return { key: `chatgpt:uc:${anonymous[1]}`, lane: '' };
  const draft = /^\/g\/(g-[a-zA-Z0-9_-]+)(?:\/project)?\/?$/.exec(parsed.pathname);
  if (parsed.pathname === '/' || draft) return { key: null, lane: draft?.[1] ?? '' };
  return null;
}

function editableText(editor) {
  if (editor.tagName === 'TEXTAREA') return editor.value;
  if ([...editor.children].every(child => ['P', 'DIV', 'BR'].includes(child.tagName))) {
    const lines = [];
    let inline = null;
    for (const child of editor.childNodes) {
      if (child.nodeType === 3) {
        inline = (inline ?? '') + child.textContent;
        continue;
      }
      if (inline !== null) { lines.push(inline); inline = null; }
      if (child.nodeName === 'BR' || (child.childNodes.length === 1 && child.firstChild?.nodeName === 'BR')) lines.push('');
      else if (child.nodeType === 1) lines.push(child.innerText ?? child.textContent);
    }
    if (inline !== null) lines.push(inline);
    return lines.join('\n').replace(/\u00a0/g, ' ');
  }
  return editor.innerText;
}

function visible(element) {
  return Boolean(element && element.getClientRects().length && !element.closest('[hidden],[aria-hidden="true"]'));
}

function capText(node, limit) {
  const text = node?.innerText ?? node?.textContent ?? '';
  return text.slice(0, limit);
}

function markdownFor(node, limit) {
  const body = node.querySelector('.markdown, [data-message-content], [data-markdown-text-style="assistant-message"]') ?? node;
  const special = [...body.querySelectorAll('pre, h1, h2, h3, h4, h5, h6')].filter(item => !item.parentElement.closest('pre'));
  if (!special.length) return capText(body, limit);
  let text = '';
  let start = body;
  let after = false;
  for (const element of special.slice(0, 300)) {
    const range = document.createRange();
    if (after) range.setStartAfter(start);
    else range.setStart(start, 0);
    range.setEndBefore(element);
    text += range.toString();
    if (text.length > limit) return text.slice(0, limit);
    if (element.tagName === 'PRE') {
      const code = element.querySelector('code') ?? element;
      const language = /(?:^|\s)language-([\w+-]+)/.exec(code.className)?.[1]
        ?? code.dataset.language ?? element.dataset.language ?? '';
      const value = code.textContent.slice(0, limit);
      const fence = value.includes('```') ? '~~~~' : '```';
      text += `\n${fence}${language}\n${value}\n${fence}\n`;
    } else {
      text += `\n${'#'.repeat(Number(element.tagName[1]))} ${element.textContent.slice(0, limit)}\n`;
    }
    if (text.length > limit) return text.slice(0, limit);
    start = element;
    after = true;
  }
  if (special.length > 300) return capText(body, limit);
  const rest = document.createRange();
  rest.setStartAfter(start);
  rest.setEnd(body, body.childNodes.length);
  return (text + rest.toString()).slice(0, limit);
}

function newest(root, selector) {
  const direct = root.lastElementChild;
  if (!direct) return null;
  let sibling = direct;
  for (let count = 0; sibling && count < 12; count++, sibling = sibling.previousElementSibling) {
    if (sibling.matches(selector) && visible(sibling)) return sibling;
    const result = [...sibling.querySelectorAll(selector)].filter(visible).at(-1);
    if (result) return result;
  }
  return null;
}

export function createChatGPTAdapter(events) {
  const controller = new AbortController();
  const { signal } = controller;
  let main, transcript, transcriptObserver, shellObserver, bodyObserver, timer, finishTimer;
  let baseline = true;
  let known = new WeakSet();
  let pending = new Set();
  let localIds = new WeakMap();
  let observedIds = new WeakMap();
  let streamed = new WeakSet();
  let needsBaseline = false;
  let lastRoute = location.href;
  let lastUser = null;
  let nativeIntent = 0;
  let stopped = false;

  function editor() { return [...document.querySelectorAll(editorSelector)].find(node => visible(node) && !node.disabled) ?? null; }
  function transcriptRoot() {
    const last = main?.querySelector(role);
    return last?.closest('[data-virtualized-turn]')?.parentElement
      ?? last?.closest(turn)?.parentElement ?? last?.parentElement?.parentElement ?? main;
  }
  function identify(node) {
    const previous = observedIds.get(node);
    const hostId = hostMessageId(node);
    if (hostId) return { id: hostId, nodeId: hostId };
    if (!localIds.has(node)) localIds.set(node, crypto.randomUUID());
    return previous ?? { id: localIds.get(node), nodeId: '' };
  }
  function signature(node) {
    const turnId = node.closest(turn)?.dataset.testid ?? '';
    return `${hostMessageId(node)}:${turnId}`;
  }
  function inspect() {
    timer = undefined;
    if (stopped) return;
    handleRoute();
    if (!main?.isConnected || !transcript?.isConnected || (transcript === main && transcript !== transcriptRoot())) attach();
    if (!transcript?.isConnected || !routeFor(location.href)) return;
    const latest = newest(transcript, role);
    if (!latest) return;
    if ((baseline || needsBaseline) && Date.now() - nativeIntent >= 15000) {
      if (needsBaseline && known.has(latest)) return;
      baseline = needsBaseline = false;
      if (latest) {
        if (!known.has(latest)) {
          known.add(latest);
          observedIds.set(latest, { ...identify(latest), signature: signature(latest) });
        }
        if (author(latest) === 'user') lastUser = latest;
      }
      if (author(latest) === 'assistant' && (unfinished(latest) || document.querySelector(generatingSelector))) {
        pending.add(latest);
        streamed.add(latest);
      }
      return;
    }
    baseline = needsBaseline = false;
    const user = author(latest) === 'user' ? latest : newest(transcript, roleSelector('user'));
    if (user && user !== lastUser && !known.has(user)) {
      const nearIntent = Date.now() - nativeIntent < 15000;
      if (nearIntent || latest === user) {
        lastUser = user;
        known.add(user);
        events.user(capText(user.querySelector('[data-user-message-bubble]') ?? user, 75000));
      }
    }
    if (author(latest) !== 'assistant') return;
    const info = identify(latest);
    const stamp = signature(latest);
    if (!known.has(latest) || observedIds.get(latest)?.signature !== stamp) {
      if (!known.has(latest) || (observedIds.get(latest)?.nodeId && info.nodeId)) pending.add(latest);
      known.add(latest);
      observedIds.set(latest, { ...info, signature: stamp });
    }
    for (const node of pending) if (node !== latest || !node.isConnected) pending.delete(node);
    if (!pending.has(latest)) return;
    const busy = unfinished(latest) || Boolean(document.querySelector(generatingSelector));
    if (busy) {
      streamed.add(latest);
      clearTimeout(finishTimer);
      finishTimer = undefined;
      return;
    }
    const container = latest.closest(turn) ?? latest.closest('article') ?? latest.parentElement;
    const controls = container.querySelector(completionSelector);
    if (!controls && !latest.matches('[data-message-complete], [data-final-response]') && !streamed.has(latest)) return;
    // An idle window after stop control removal or visible turn actions.
    if (!finishTimer) finishTimer = setTimeout(() => {
      finishTimer = undefined;
      if (!latest.isConnected || !pending.has(latest) || unfinished(latest) || document.querySelector(generatingSelector)) return;
      if (latest.matches('li[data-message-role]:not([data-assistant-content-started])')) return;
      const text = markdownFor(latest, events.limit() + 1);
      if (!text.trim()) return;
      pending.delete(latest);
      events.response({ ...identify(latest), text });
    }, 650);
  }
  function schedule() {
    if (!timer && !stopped) timer = setTimeout(inspect, 55);
    if (finishTimer) {
      clearTimeout(finishTimer);
      finishTimer = undefined;
    }
  }
  function attach() {
    const nextMain = document.querySelector('main, [role="main"]');
    if (nextMain !== main) {
      shellObserver?.disconnect();
      main = nextMain;
      shellObserver = main && new MutationObserver(records => {
        if (!transcript?.isConnected || transcript === main || records.some(record => {
          return [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 && (
            node.matches(generatingSelector) || node.querySelector(generatingSelector)
            || node.matches(editorSelector) || node.querySelector(editorSelector)
          ));
        })) schedule();
      });
      shellObserver?.observe(main, { childList: true, subtree: true });
      watchShell();
    }
    const next = transcriptRoot();
    if (next !== transcript) {
      transcriptObserver?.disconnect();
      transcript = next;
      transcriptObserver = transcript && new MutationObserver(schedule);
      transcriptObserver?.observe(transcript, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: [
          'id', 'data-message-id', 'data-is-streaming', 'data-message-status',
          'data-message-complete', 'data-assistant-content-started',
          'data-final-response', 'data-chatgpt-assistant-response', 'data-accepted-prompt-id', 'data-chatgpt-search-message-ids',
        ],
      });
    }
  }
  function watchShell() {
    bodyObserver.disconnect();
    if (!main) {
      bodyObserver.observe(document.body, { childList: true, subtree: true });
      return;
    }
    for (let node = main.parentElement; node; node = node.parentElement) {
      bodyObserver.observe(node, { childList: true });
    }
  }
  function handleRoute() {
    if (location.href === lastRoute) return;
    const oldRoute = routeFor(lastRoute);
    const next = routeFor(location.href);
    lastRoute = location.href;
    const send = Boolean(oldRoute && oldRoute.key === null && next?.key
      && (!oldRoute.lane || oldRoute.lane === next.lane) && Date.now() - nativeIntent < 15000);
    if ((oldRoute?.key !== next?.key || oldRoute?.lane !== next?.lane) && !send) {
      needsBaseline = true;
      pending.clear();
      known = new WeakSet();
      observedIds = new WeakMap();
      lastUser = null;
      nativeIntent = 0;
      // Same-document routes can paint the preceding conversation for a frame.
      for (const kind of ['user', 'assistant']) {
        const node = transcript && newest(transcript, roleSelector(kind));
        if (node) {
          known.add(node);
          observedIds.set(node, { ...identify(node), signature: signature(node) });
        }
      }
    }
    events.route(next, send);
    schedule();
  }

  window.navigation?.addEventListener('currententrychange', handleRoute, { signal });
  window.addEventListener('popstate', handleRoute, { signal });
  window.addEventListener('focus', schedule, { signal });
  document.addEventListener('click', event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const send = event.target.closest(sendSelector);
    if (send) {
      const input = editor();
      if (input && (main?.contains(send) || input.closest('form, [role="form"]')?.contains(send))) {
        nativeIntent = Date.now();
        events.intent();
      }
    } else if (event.target.closest(regenerateSelector) && main?.contains(event.target)) {
      events.regenerate();
    } else if (event.target.closest('a[href]')) {
      const href = event.target.closest('a').href;
      if (href !== location.href && routeFor(href)) nativeIntent = 0;
      schedule();
    }
  }, { capture: true, signal });
  document.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey
      && !event.metaKey && !event.isComposing && event.target === editor()) {
      nativeIntent = Date.now();
      events.intent();
    }
  }, { capture: true, signal });
  document.addEventListener('submit', event => {
    if (event.isTrusted && event.target.contains(editor())) {
      nativeIntent = Date.now();
      events.intent();
    }
  }, { capture: true, signal });

  if (!window.navigation) document.addEventListener('input', schedule, { signal });
  bodyObserver = new MutationObserver(() => {
    if (!main?.isConnected) schedule();
  });
  // App-shell changes only. Transcript updates are observed separately.
  watchShell();
  attach();
  inspect();

  return {
    read: () => { const input = editor(); return input ? editableText(input) : null; },
    composerBounds() {
      const input = editor();
      if (!input) return null;
      const form = input.closest('form, [role="form"]');
      const send = form?.querySelector(sendSelector) ?? main?.querySelector(sendSelector);
      return (visible(send) ? send : form ?? input).getBoundingClientRect();
    },
    write(expected, value) {
      const input = editor();
      if (!input || !visible(input) || editableText(input) !== expected) return false;
      if (expected === value) return true;
      if (input.tagName !== 'TEXTAREA' && input.querySelector(':scope > :not(p,div,br), :scope p :not(br), :scope div :not(br)')) return false;
      input.focus();
      if (input.tagName === 'TEXTAREA') input.select();
      else {
        const selection = window.getSelection();
        if (!selection) return false;
        const range = document.createRange();
        range.selectNodeContents(input);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      document.execCommand('insertText', false, value);
      if (editableText(input) === value) return true;
      if (input.isConnected && editableText(input) !== expected) document.execCommand('undo');
      return false;
    },
    latest() {
      if (document.querySelector(generatingSelector)) return null;
      const node = transcript && newest(transcript, roleSelector('assistant'));
      return node && !unfinished(node) ? { ...identify(node), text: markdownFor(node, events.limit() + 1) } : null;
    },
    reveal(nodeId) {
      if (!safeId(nodeId)) return false;
      const node = main?.querySelector(`[data-message-id="${nodeId}"], li[data-message-role][id="${nodeId}"], [data-chatgpt-search-message-ids~="${nodeId}"]`);
      if (!node) return false;
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      return true;
    },
    stop() {
      stopped = true;
      controller.abort();
      bodyObserver.disconnect();
      shellObserver?.disconnect();
      transcriptObserver?.disconnect();
      clearTimeout(timer);
      clearTimeout(finishTimer);
    },
  };
}
