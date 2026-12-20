import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const work = resolve(root, 'test-results');
await mkdir(work, { recursive: true });
const profile = await mkdtemp(join(work, 'chromium-'));
const args = process.argv.slice(2);
const live = args.includes('--live');
const executable = args.find(arg => arg !== '--live') || process.env.BRUCE_BROWSER
  || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium');
const fixture = (await readFile(new URL('./chatgpt.html', import.meta.url))).toString('base64');
const browser = spawn(executable, [
  '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--disable-gpu-shader-disk-cache',
  '--window-size=1400,900', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true });

let errors = '';
browser.stderr.setEncoding('utf8');
browser.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
const pending = new Map();
const handlers = new Map();
let buffer = '';
let seq = 0;
function failed(error) {
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
}
browser.on('error', failed);
browser.on('exit', code => failed(new Error(`Chromium exited with ${code}. ${errors}`)));
browser.stdio[3].on('error', failed);
browser.stdio[4].setEncoding('utf8');
browser.stdio[4].on('data', chunk => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf('\0')) >= 0;) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (!message.id) { handlers.get(message.method)?.(message); continue; }
    const request = pending.get(message.id);
    if (!request) continue;
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  }
});
function command(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out during ${method}. ${errors}`));
    }, 12000);
    pending.set(id, {
      resolve: result => { clearTimeout(timeout); pending.delete(id); resolve(result); },
      reject: error => { clearTimeout(timeout); pending.delete(id); reject(error); },
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function waitFor(test, description, timeout = 9000) {
  const expire = Date.now() + timeout;
  while (Date.now() < expire) {
    try { if (await test()) return; }
    catch (error) { if (!/context|node with given|Cannot find object/i.test(error.message)) throw error; }
    await delay(90);
  }
  throw new Error(`Failed to observe ${description}`);
}

try {
  const version = await command('Browser.getVersion');
  const { id } = await command('Extensions.loadUnpacked', { path: root });
  assert.ok(id);
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => command(method, params, sessionId);
  const origin = 'https://chatgpt.com';
  let blocked = 0;
  let fulfilled = 0;
  let documentStatus;
  const uncaught = [];
  const extensionRequests = [];
  handlers.set('Network.requestWillBeSent', ({ params }) => {
    if (/^https?:/.test(params.request.url)
      && params.initiator.stack?.callFrames.some(frame => frame.url.startsWith(`chrome-extension://${id}/`))) {
      extensionRequests.push(params.request.url);
    }
  });
  handlers.set('Runtime.exceptionThrown', message => uncaught.push(message.params.exceptionDetails.text));
  handlers.set('Network.responseReceived', ({ params }) => {
    if (params.type === 'Document') documentStatus = params.response.status;
  });
  handlers.set('Fetch.requestPaused', ({ params, sessionId }) => {
    const url = new URL(params.request.url);
    const local = url.origin === origin && params.resourceType === 'Document';
    if (local) fulfilled++;
    else blocked++;
    const payload = local ? {
      requestId: params.requestId, responseCode: 200, body: fixture,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
    } : { requestId: params.requestId, errorReason: 'BlockedByClient' };
    command(local ? 'Fetch.fulfillRequest' : 'Fetch.failRequest', payload, sessionId).catch(error => uncaught.push(error.message));
  });
  await page('Runtime.enable');
  await page('DOM.enable');
  await page('Network.enable');
  if (!live) await page('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }, { urlPattern: 'http://*' }] });
  const navigation = await page('Page.navigate', { url: origin + '/' });
  if (navigation.errorText) throw new Error(`Could not open ChatGPT. ${navigation.errorText}`);

  const evaluate = async expression => {
    const response = await page('Runtime.evaluate', { expression, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  async function within(fn, ...values) {
    const { root: dom } = await page('DOM.getDocument', { depth: 3, pierce: true });
    const html = dom.children.find(node => node.nodeName === 'HTML');
    const host = html?.children?.find(node => node.attributes?.includes('bruce-extension'));
    const shadow = host?.shadowRoots?.[0];
    if (!shadow) return undefined;
    const { object } = await page('DOM.resolveNode', { nodeId: shadow.nodeId });
    try {
      const response = await page('Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: fn.toString(), arguments: values.map(value => ({ value })),
        returnByValue: true,
      });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result.value;
    } finally { await page('Runtime.releaseObject', { objectId: object.objectId }); }
  }
  const text = () => within(function () { return this.querySelector('.app')?.innerText ?? ''; });
  const see = value => waitFor(async () => (await text())?.includes(value), value);
  const click = async value => assert.ok(await within(function (label) {
    const child = [...this.querySelectorAll('button, summary')].find(button => button.getClientRects().length
      && (button.textContent.trim() === label || button.getAttribute('aria-label') === label));
    if (!child || child.disabled) return false;
    child.click();
    return true;
  }, value), `Could not click ${value}`);
  const set = async (label, value) => assert.ok(await within(function (label, value) {
    const node = [...this.querySelectorAll('label')].find(item => item.querySelector('.label')?.textContent === label && item.getClientRects().length);
    const field = node?.querySelector('input, select, textarea');
    if (!field) return false;
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, label, value), `Could not fill ${label}`);
  async function press([x, y]) {
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
  async function nativeClick(selector) {
    await press(await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; })()`));
  }

  if (live) {
    // Use a fresh, signed-out profile and exercise the actual editor without submitting a message.
    const composer = '#prompt-textarea[contenteditable="true"], textarea#prompt-textarea, [data-composer-markdown][contenteditable="true"][role="textbox"], #mobile-composer-prompt[contenteditable="true"], textarea#mobile-composer-prompt';
    try {
      await waitFor(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(composer)})?.getClientRects().length)`),
        'the live ChatGPT composer', 25000);
      await see('New conversation');
    } catch (error) {
      const title = await evaluate('document.title');
      throw new Error(`${error.message}. Document status ${documentStatus ?? 'unavailable'}, page title ${JSON.stringify(title)}.`);
    }
    await click('Add constraint');
    await set('Keyword', 'LOCAL-FIRST');
    await set('Instruction', 'Keep processing local.');
    await click('Save');
    await see('LOCAL-FIRST');
    const original = 'This is a local BRUCE verification draft.\n\nKeep this paragraph.';
    await nativeClick(composer);
    await page('Input.insertText', { text: original });
    await click('Prepare prompt');
    const preview = await within(function () { return this.querySelector('textarea[readonly]').value; });
    assert.ok(preview.startsWith(original + '\n\n'), 'The preview should preserve the live draft.');
    assert.match(preview, /LOCAL-FIRST: Keep processing local\./);
    await click('Apply to composer');
    if (await within(function () { return !this.querySelector('.launcher').hidden; })) await click('Expand BRUCE');
    await see('Prompt prepared in ChatGPT');
    await click('Prepare prompt');
    assert.equal(await within(function () { return this.querySelector('textarea[readonly]').value; }), preview);
    assert.deepEqual(extensionRequests, []);
    const screenshot = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(work, 'browser-live.png'), Buffer.from(screenshot.data, 'base64'));
    console.log(`${version.product}: live ChatGPT smoke test passed (signed-out sidebar, rule creation, multiline preview and insertion, repeated preparation). No message was submitted.`);
  } else {
    await see('New conversation');
    const mainWidth = await evaluate('document.body.getBoundingClientRect().width');
    assert.ok(mainWidth < await evaluate('window.innerWidth') - 300, 'The wide sidebar should reserve room beside ChatGPT.');
    await click('Add constraint');
    await set('Keyword', 'NO-ORM');
    await set('Instruction', 'Do not use any ORM.');
    await click('Validation and conflict options');
    await set('Validation', 'forbidden-imports');
    await set('Check values, one per line', 'typeorm');
    await click('Save');
    await see('NO-ORM');
    await click('NO-ORM');
    await see('Do not use any ORM.');
    await click('Back to Constraints');
    await evaluate("document.querySelector('#prompt-textarea').textContent = 'Write a repository.'");
    await click('Prepare prompt');
    await click('Apply to composer');
    await see('Prompt prepared in ChatGPT');
    await click('Prepare prompt');
    assert.equal(await within(function () {
      return this.querySelector('textarea[readonly]').value.split('[BRUCE ACTIVE CONSTRAINTS]').length;
    }), 2);
    await nativeClick('[data-testid="send-button"]');
    await see('1 flagged');
    await click('Checks');
    await see('1 anchored');
    assert.ok(await within(function () {
      const turn = this.querySelector('.turn-button');
      turn?.click();
      return Boolean(turn);
    }));
    assert.ok(await within(function () {
      const finding = this.querySelector('.finding');
      if (finding) finding.open = true;
      return Boolean(finding);
    }));
    await see('Code block line 1');
    await see('Found an import of typeorm.');
    await click('Prepare corrective prompt');
    await see('Corrective prompt');

    await nativeClick('a[href="/c/other"]');
    await see('Add a constraint to carry');
    await nativeClick('a[href="/c/created"]');
    await see('NO-ORM');
    await page('Page.reload');
    await see('NO-ORM');
    assert.equal(await evaluate("document.querySelectorAll('#bruce-extension').length"), 1);

    await evaluate("document.querySelector('#prompt-textarea').id = 'unrecognized-editor'");
    await click('Prepare prompt');
    await see('editor was not detected');
    assert.ok(await within(function () {
      return [...this.querySelectorAll('button')].find(button => button.textContent === 'Apply to composer').disabled;
    }));
    await click('Back to Constraints');
    await click('Collapse BRUCE');
    await waitFor(() => within(function () { return !this.querySelector('.launcher').hidden; }), 'collapsed launcher');
    assert.ok(await evaluate('document.body.getBoundingClientRect().width') > mainWidth + 300, 'Collapsing the sidebar should restore chat width.');
    await click('Expand BRUCE');
    await see('NO-ORM');

    const { targetId: tab2 } = await command('Target.createTarget', { url: 'about:blank' });
    const { sessionId: session2 } = await command('Target.attachToTarget', { targetId: tab2, flatten: true });
    const other = (method, params) => command(method, params, session2);
    await other('DOM.enable');
    await other('Network.enable');
    await other('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }, { urlPattern: 'http://*' }] });
    await other('Page.navigate', { url: origin + '/c/created' });
    async function secondTabText() {
      const { root } = await other('DOM.getDocument', { depth: -1, pierce: true });
      const html = root.children.find(node => node.nodeName === 'HTML');
      const host = html?.children?.find(node => node.attributes?.includes('bruce-extension'));
      return JSON.stringify(host?.shadowRoots ?? []);
    }
    await waitFor(async () => (await secondTabText()).includes('NO-ORM'), 'the first tab’s constraints in the second tab');
    await click('Add constraint');
    await set('Keyword', 'LOCAL-FIRST');
    await set('Instruction', 'Keep processing local.');
    await click('Save');
    await see('LOCAL-FIRST');
    await waitFor(async () => (await secondTabText()).includes('LOCAL-FIRST'), 'multi-tab synchronization');
    await command('Target.closeTarget', { targetId: tab2 });

    await click('No project');
    await see('Import a project JSON file');
    async function importFile(path) {
      const { root: details } = await page('DOM.getDocument', { depth: 3, pierce: true });
      const html = details.children.find(node => node.nodeName === 'HTML');
      const host = html.children.find(node => node.attributes?.includes('bruce-extension'));
      const { nodeId } = await page('DOM.querySelector', {
        nodeId: host.shadowRoots[0].nodeId, selector: 'input[type="file"]',
      });
      await page('DOM.setFileInputFiles', { nodeId, files: [path] });
    }
    await importFile(join(root, 'examples', 'engineering-prep.json'));
    await see('Engineering Exam Preparation');
    const exports = join(profile, 'exports');
    await mkdir(exports);
    let download;
    handlers.set('Browser.downloadWillBegin', message => { download = message.params; });
    await command('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: exports, eventsEnabled: true });
    await press(await within(function () {
      const node = [...this.querySelectorAll('button')].find(button => button.textContent === 'Export .bruce.json');
      const rect = node.getBoundingClientRect();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    }));
    let exported;
    await waitFor(async () => {
      if (!download) return false;
      try { exported = JSON.parse(await readFile(join(exports, download.guid), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return Boolean(exported);
    }, 'project configuration export');
    assert.equal(exported.name, 'Engineering Exam Preparation');
    assert.equal(exported.phases.length, 3);
    assert.equal(exported.prompt.budget, 2200);
    const invalid = join(exports, 'invalid.json');
    await writeFile(invalid, '{"schemaVersion":900}');
    await importFile(invalid);
    await see('Unsupported project schema version');
    await see('Engineering Exam Preparation');
    await click('Back to Constraints');
    await click('Workflow');
    await see('Concept Explanation');
    await see('JNTU Examination Answers');
    await see('Examination Cheat Sheet');
    assert.ok(await within(function () {
      const field = this.querySelector('[aria-label="Status for JNTU Examination Answers"]');
      if (!field) return false;
      field.value = 'active';
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }));
    await waitFor(() => within(function () {
      return this.querySelector('.phase[data-active]')?.textContent.includes('JNTU Examination Answers');
    }), 'an active imported phase');
    await evaluate(`(() => {
      const editor = document.querySelector('#unrecognized-editor');
      editor.id = 'prompt-textarea';
      const strong = document.createElement('strong');
      strong.textContent = 'Keep this draft.';
      editor.append(strong);
    })()`);
    await click('Prepare prompt');
    assert.ok(await within(function () {
      return this.querySelector('textarea[readonly]').value.includes('Current phase: JNTU Examination Answers');
    }));
    await click('Apply to composer');
    await see('could not safely update this editor');
    assert.equal(await evaluate("document.querySelector('#prompt-textarea strong').textContent"), 'Keep this draft.');
    await click('Back to Workflow');

    await page('Performance.enable');
    const cpu = async () => (await page('Performance.getMetrics')).metrics.find(metric => metric.name === 'TaskDuration').value;
    const t0 = await cpu();
    await delay(1500);
    const idleMs = 1000 * ((await cpu()) - t0);
    const screenshot = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(work, 'browser-fixture.png'), Buffer.from(screenshot.data, 'base64'));

    await page('Page.navigate', { url: origin + '/?mobile-composer=true' });
    await see('New conversation');
    await click('Add constraint');
    await set('Keyword', 'PLAIN-TEXT');
    await set('Instruction', 'Use plain text.');
    await click('Validation and conflict options');
    await set('Validation', 'required-text');
    await set('Check values, one per line', 'typeorm');
    await click('Save');
    await see('PLAIN-TEXT');
    const mobileDraft = 'Preserve the first line.\n\nPreserve the second line.';
    await nativeClick('#mobile-composer-prompt');
    await page('Input.insertText', { text: mobileDraft });
    await click('Prepare prompt');
    await click('Apply to composer');
    const applied = await evaluate("document.querySelector('#mobile-composer-prompt').value");
    assert.ok(applied.startsWith(mobileDraft + '\n\n'));
    assert.match(applied, /PLAIN-TEXT: Use plain text\./);
    await waitFor(() => within(function () { return !this.querySelector('.launcher').hidden; }), 'launcher after applying beside a covered Send button');
    assert.equal(await evaluate(`(() => {
      const send = document.querySelector('[data-testid="send-button"]');
      const rect = send.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2) === send;
    })()`), true);
    await click('Expand BRUCE');
    await see('Prompt prepared in ChatGPT');
    await click('Collapse BRUCE');
    await waitFor(() => within(function () { return !this.querySelector('.launcher').hidden; }), 'launcher before signed-out send');
    await nativeClick('[data-testid="send-button"]');
    await waitFor(() => evaluate("location.pathname === '/uc/signed-out'"), 'the signed-out conversation URL');
    await waitFor(() => within(function () { return !this.querySelector('.launcher').hidden; }), 'launcher after the conversation changes');
    await click('Expand BRUCE');
    await see('Active constraints');
    await click('Checks');
    await see('No open findings');
    await see('1 anchored');
    await page('Page.navigate', { url: origin + '/?signed-in-composer=true' });
    await see('Active constraints');
    await click('Add constraint');
    await set('Keyword', 'SIGNED-IN');
    await set('Instruction', 'Include fixture code.');
    await click('Save');
    await see('SIGNED-IN');
    await evaluate(`document.querySelector('[data-composer-markdown]').textContent = 'Draft from the signed-in editor.'`);
    await click('Prepare prompt');
    assert.match(await within(function () { return this.querySelector('textarea[readonly]').value; }),
      /^Draft from the signed-in editor\.[\s\S]+SIGNED-IN: Include fixture code\./);
    await click('Apply to composer');
    await nativeClick('[data-testid="send-button"]');
    await see('Active constraints');
    await click('Checks');
    await see('1 anchored');

    assert.deepEqual(uncaught, []);
    assert.deepEqual(extensionRequests, []);
    console.log(`${version.product}: fixture passed (draft migration, reload, scope isolation, multi-tab sync, anchoring, streaming, evidence, correction, JSON import/export, phases, desktop and signed-out composers, fallback).`);
    console.log(`Renderer TaskDuration over 1.5 s idle: ${idleMs.toFixed(3)} ms. Fixture documents: ${fulfilled}. Blocked page requests: ${blocked}. HTTP(S) requests with an extension initiator: ${extensionRequests.length}.`);
  }
} finally {
  if (browser.pid && browser.exitCode === null) {
    const exited = once(browser, 'exit');
    try { await command('Browser.close'); } catch { browser.kill(); }
    await exited;
  }
  if (dirname(profile) === work && profile.startsWith(work + sep)) {
    await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }
}
