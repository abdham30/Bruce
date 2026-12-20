# BRUCE — Live Constraint Harness

BRUCE is a desktop Chrome and Edge extension for managing rules inside ChatGPT. Keep reusable instructions in keyword chips, activate phase-specific rules as work progresses, and preview the exact text BRUCE can add to your draft. Local checks flag configured patterns in completed replies and keep a bounded record of the findings.

## Install

1. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
2. Enable **Developer mode**, then choose **Load unpacked**.
3. Select the **Bruce** folder containing `manifest.json`. No install command, build, account, or API key is required for the extension.
4. Open or refresh `https://chatgpt.com/`. BRUCE appears at the upper right. Use the extension’s toolbar button to show the sidebar after hiding it.

## Use BRUCE

1. Choose **Add constraint**, enter a keyword such as `SECURITY`, then add one plain-language instruction per rule. Each rule has its own severity, enable switch, validation settings, and optional examples. Open a chip to inspect, modify, duplicate, reorder, or delete it.
2. Keep the default **Conversation** scope for chat-specific rules. Choose **Global** explicitly to share a rule across ChatGPT conversations. Select a project from the sidebar header to attach reusable rules and workflow templates.
3. In **Workflow**, add phases and select **Active** for the current one. To reuse phases across a project, create them under **Manage project phases**. A phase-scoped chip can belong to one conversation or its project’s phase template. Mark completion manually.
4. Type a draft and choose **Prepare prompt**. Inspect the resulting text, then choose **Apply to composer** or **Copy prompt**. Send using ChatGPT. BRUCE collapses to its launcher when its panel would cover the composer controls after applying. If you edit the draft or the constraints between preview and apply, open a fresh preview.
5. Open **Checks** after a reply completes. Expand a finding to see its rule, evidence, and code-block line when available. **Prepare corrective prompt** opens a new preview. Dismiss a false positive or approve a one-off exception within the finding.

Open **Projects** through the project name or **No project** in the header. Import a supplied example or a local `.bruce.json` file using the file picker. Export writes a portable project configuration with group IDs, versions, rules, phases, and preferences. Import creates a separate project with its own ID. Conversation attachments, active phase status, findings, and local history stay in browser storage.

- [Engineering Exam Preparation](examples/engineering-prep.json) has three phases and `SYLLABUS`, `DIAGRAMS`, `JNTU`, and `EXAM-FOCUSED` chips. Add `GND` with your own definition if your workflow uses it.
- [Software Development](examples/developer-project.json) has six phases and examples for forbidden imports, manifest dependencies, a limited credential pattern, and manual review.

## Scopes and conflicts

Scope precedence is **Single turn → Phase → Conversation → Project → Global**. A single-turn group disables itself after BRUCE observes an outgoing turn. Pinning moves a chip ahead of its unpinned peers, and the reorder controls change its position within the same group collection. Project defaults apply while a profile is attached. Standalone conversations use the defaults in **Settings**.

BRUCE recognizes directly opposing instructions such as “Use an ORM” and “Do not use any ORM,” as well as contradictory check directions for identical text or patterns. For other mutually exclusive requirements, assign their rules the same **Conflict key** and different **Choice** values. A conflict involving a hard rule requires an explicit choice before BRUCE anchors the set. Approvals are conversation-specific and tied to rule versions. Soft conflicts show which choice took precedence.

Adaptive mode includes hard rules, then ranks optional rules by phase, recency, explicit chip references, and keyword matches. Hard-only omits optional rules. All-active includes optional rules as budget permits. Off leaves the draft as written. The budget counts characters in the added block. If the hard rules exceed that budget, BRUCE refuses to generate a partial constraint block. The preparation guard can also disable copying through BRUCE when a configuration issue blocks preparation. ChatGPT’s send action remains available.

Natural-language capture is available in the group editor. BRUCE can also suggest rules after a supported user turn. Suggestions require review and an explicit save. Disable them in the attached project or conversation defaults.

## Validation and privacy

| Check | Coverage |
| --- | --- |
| Required or forbidden text | Case-insensitive literal matching |
| Required headings | Markdown ATX headings in visible prose |
| Forbidden imports | Recognizable JavaScript and Python import or require forms |
| Forbidden dependencies | Exact package names in JSON package manifests. `*` checks runtime, optional, and peer packages |
| Structure | Required languages on fenced code blocks |
| Regular expression / custom pattern | Case-insensitive patterns with literals, classes, anchors, and one bounded repeat of at most 32 |
| Manual review | Semantic instructions and rules with no deterministic check |

**Anchored** records a BRUCE block observed in the outgoing user turn. **Passed** describes a configured deterministic check. **Unchecked** indicates incomplete coverage, for example when a manifest is absent or a reply exceeds the validation limit. **Manual review** calls for human judgment. **Inactive** identifies rules that are currently off or outside the active phase. Sensitive pattern checks withhold matched text and leave unmatched answers for manual review.

The extension uses the `storage` permission and runs its content script on `https://chatgpt.com/*`. It stores rules, workflow state, preferences, nearby evidence excerpts, and check metadata in `chrome.storage.local`. It does not retain full messages or call an external endpoint. BRUCE uses ChatGPT’s visible composer and rendered messages. **Settings** provides conversation deletion, retention limits, evidence limits, and a full reset. Delete a project through **Projects**, or clear turn records through **Checks**. Use the toolbar button or refresh the page after disabling or removing the extension if an already-open tab still shows its injected panel.

## Architecture

| Area | Implementation |
| --- | --- |
| Browser integration | [Manifest](manifest.json), [content entry point](src/content.js), [controller](src/main.js), and [ChatGPT adapter](src/adapters/chatgpt.js) |
| UI | [Shadow DOM sidebar](src/ui/sidebar.js), [editors](src/ui/editors.js), [DOM builders](src/ui/dom.js), and [styles](src/ui/sidebar.css) |
| Core | [Versioned model](src/core/model.js), [scope and prompt engine](src/core/engine.js), [validation](src/core/validation.js), and [data operations](src/core/store.js) |
| Local persistence | [Event-driven service worker](src/background.js) serializes writes and prevents stale editors from overwriting newer changes. Content scripts synchronize through storage change events |

The adapter exposes route, composer, visible turn, and response-completion operations. It observes the current transcript and relevant composer changes, debounces streaming updates, and disconnects when its document unloads. A browser history entry identifies an unsaved conversation. A recognized initial submission can transfer that draft’s BRUCE data to its permanent conversation ID. An existing destination is kept intact. The core has no DOM dependencies.

The data model validates imported schema version 1, supports upgrading earlier version 0 state, and uses stable group and rule IDs. Retention is configurable from 1 to 40 records per history. The default response check reads up to 24,000 characters and stores excerpts of at most 120 characters. Imported files have a 220 KB limit, and stored state has a 9 MB guard below the browser quota.

## Verification

With Node.js 22 or later installed, run the following from the repository root.

```powershell
npm test
npm run measure
npm run test:browser
npm run test:browser -- "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
```

The browser runner uses a disposable profile and intercepts ChatGPT document requests to serve [a local DOM fixture](tests/browser/chatgpt.html). It covers the unpacked extension, multiline prompt preparation, draft migration, refresh persistence, conversation isolation, second-tab synchronization, a streaming response, code evidence, a corrective prompt, JSON import and export, phase activation, and missing or rich-text composers. Pass another Chromium executable as the optional argument or through `BRUCE_BROWSER`. Use a Chromium build supporting the DevTools `Extensions.loadUnpacked` command.

### Live ChatGPT checks

In interactive Chrome, the signed-out ChatGPT home page passed rule creation, multiline draft preparation, direct composer insertion, and repeat preparation without a duplicate block. The sidebar collapsed to expose the live **Send** button after applying. A separate submitted test migrated to the signed-out conversation URL, recorded the completed reply automatically, and marked an anchored required-text rule **Passed**.

A signed-in Temporary Chat in Chrome passed draft preview, copy-and-paste into the ProseMirror composer, and automatic reply detection with an anchored required-text rule marked **Passed**. That composer rejected direct insertion and preserved the draft, so the test used **Copy prompt**.

Run `npm run test:browser -- --live` to try the signed-out composer smoke test in a disposable Chrome profile. It creates a local rule, checks a multiline preview, and applies it to the live composer without sending a message. If ChatGPT serves a browser verification page to the test profile, the runner reports the HTTP status and page title. In the latest run, the headless profile received HTTP 403 before the composer loaded.

Use these steps to verify live behavior with the ChatGPT account and layout you use.

1. In a new chat, create a chip with two rules. Disable one rule, rename the chip, send a prepared two-paragraph draft, and refresh after ChatGPT assigns a conversation URL. Confirm the rule states and rename history persisted. Open a different chat and check that the conversation chip is absent.
2. Import the engineering profile and attach it to two chats. Activate different phases in each chat and compare their prompt previews. Export and reimport the profile and verify its phase templates and settings. Attempt an invalid JSON import and check that the attached project is unchanged.
3. Create opposing hard rules and confirm preparation shows the conflict. Approve one choice and re-open the preview. Reduce the budget until the hard rules exceed it and confirm BRUCE leaves the editor untouched.
4. In a test chat, set a forbidden-import rule for `typeorm` and request an example containing that import. Check the generated response, regenerate it, then open the finding and its corrective prompt. Verify **Check latest response** works if completion is not detected automatically.
5. Position and resize the sidebar on both edges, try both themes, and navigate using the keyboard. Hide it and reopen it from the toolbar. Disable the extension, refresh ChatGPT, and verify the host composer still works.

### Measured locally

| Measurement | Result |
| --- | --- |
| Manifest, source, and icons | 119,930 bytes |
| Scope resolution and prompt preparation | 0.074 ms median, 0.177 ms p95 |
| Deterministic response checks | 0.114 ms median, 0.258 ms p95 |
| Chrome 159 renderer task time over 1.5 s idle | 4.742 ms |
| Edge 159 renderer task time over 1.5 s idle | 3.456 ms |
| HTTP(S) requests with an extension initiator in each browser fixture | 0 |

The Node benchmark used eight active rules and a 23,782-character sample response. The browser idle times measure renderer-wide work in the fixture. Live ChatGPT performance remains unmeasured.

## Known limitations and roadmap

- ChatGPT’s DOM can change by rollout or conversation type. If direct insertion is unavailable, copy the preview. If automatic completion is unavailable, use **Check latest response** where the response can still be identified. Other AI platforms and shared-chat pages are outside current support.
- Conflict detection covers explicit keys and a limited set of deterministic contradictions. Broader semantic conflicts and semantic compliance require review.
- Generated manifests are checked as pasted JSON, so earlier dependency baselines, diffs, lockfiles, and files outside the page are outside the check’s coverage. A recognized package or credential-like pattern can still require contextual review.
- The adapter uses visible message IDs when available. If a response has no accessible ID, navigation to it is unavailable. A refresh during a send can interrupt attribution to the exact outbound rule set. Unsaved draft restoration depends on the browser restoring the same history entry.
- Future releases can expand adapter coverage, add manifest baseline comparisons, and expose portable rule and validation interfaces to editors or local coding tools.

Browser behavior references. [Chrome extension content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), [Chrome extension messaging](https://developer.chrome.com/docs/extensions/develop/concepts/messaging), [Navigation history entry changes](https://developer.mozilla.org/en-US/docs/Web/API/NavigationCurrentEntryChangeEvent).
