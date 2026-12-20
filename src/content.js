(() => {
  if (globalThis.bruceStarting) return;
  globalThis.bruceStarting = true;
  import(chrome.runtime.getURL('src/main.js'))
    .then(({ start }) => start())
    .catch(error => console.warn('BRUCE could not start.', error.message));
})();
