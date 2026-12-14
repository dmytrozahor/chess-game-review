// Free Game Review — background service worker.
// 1) Fetches the PUBLIC chess.com API (api.chess.com/pub/...) for the content script.
// 2) Keeps one offscreen document alive that hosts the bundled Stockfish workers.
const API = /^https:\/\/api\.chess\.com\/pub\//;
let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: 'offscreen.html', reasons: ['WORKERS'],
      justification: 'Runs the bundled Stockfish engine (Web Workers) to analyse finished games locally.',
    }).finally(() => { creating = null; });
  }
  await creating;
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'fgr:json') {
    if (!API.test(msg.url)) { reply({ ok: false, error: 'only api.chess.com/pub URLs are allowed' }); return false; }
    fetch(msg.url, { headers: { Accept: 'application/json' } })
      .then(async (r) => (r.ok ? reply({ ok: true, data: await r.json() }) : reply({ ok: false, error: 'HTTP ' + r.status + ' for ' + msg.url })))
      .catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'fgr:download') {
    const bytes = new TextEncoder().encode(String(msg.text));
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const safe = String(msg.name || 'export.txt').replace(/[^\w.\- ]+/g, '_');
    chrome.downloads.download({ url: `data:${msg.mime || 'text/plain'};base64,${btoa(bin)}`, filename: safe, saveAs: false })
      .then(() => reply({ ok: true })).catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'fgr:offscreen') {
    ensureOffscreen().then(() => reply({ ok: true })).catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  return false;
});

// Toolbar icon: bring the review panel back on the current chess.com tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'fgr:show' }).catch(() => {}); // only chess.com tabs have a receiver
});
