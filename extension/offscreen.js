// One Stockfish Web Worker per connected port (one port = one engine in the content script).
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'fgr-engine') return;
  const w = new Worker('engine/stockfish-19-lite-single.js');
  w.onmessage = (e) => { try { port.postMessage(String(e.data)); } catch (err) { w.terminate(); } };
  w.onerror = (e) => { try { port.postMessage('info string engine error ' + (e.message || '')); } catch (err) { /* port gone */ } };
  port.onMessage.addListener((cmd) => w.postMessage(String(cmd)));
  port.onDisconnect.addListener(() => w.terminate());
});
