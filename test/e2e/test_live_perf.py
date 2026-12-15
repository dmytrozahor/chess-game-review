# Live bot analysis: how much main-thread work the extension causes while you play (long tasks, DOM rewrites), and label latency.
import asyncio, json, os, re, subprocess, time
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SANS = json.load(open(f'{ROOT}/test/games.json'))[0]['moves'].split()
def mock(n): return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(n - 1), '', str(n)], text=True)
ADD = """(san) => { const list = document.querySelector('wc-simple-move-list'); const n = list.querySelectorAll('[data-node]').length;
  list.querySelectorAll('.selected').forEach((e) => e.classList.remove('selected'));
  list.insertAdjacentHTML('beforeend', `<div class="main-line-row"><div class="node" data-node="0-${n}"><span class="node-highlight-content selected">${san}</span></div></div>`); }"""
PROBE = """() => { window.__lt = 0; window.__ltn = 0; window.__mut = 0;
  new PerformanceObserver((l) => l.getEntries().forEach((e) => { window.__lt += e.duration; window.__ltn++; })).observe({ type: 'longtask', buffered: false });
  new MutationObserver((ms) => { for (const m of ms) if (m.target.closest && (m.target.closest('#fgr-overlay') || m.target.closest('#fgr-evalbar') || m.target.closest('#fgr'))) window.__mut++; })
    .observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true }); }"""
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-perf', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9349'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9349')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        await ctx.route(re.compile(r'https://www\.chess\.com/play/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(10)))
        page = ctx.pages[0]
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'normal',workers:1,liveBots:true,showHint:true,moveRatings:true}));localStorage.setItem('fgr:collapsed','false');")
        q = lambda js: page.evaluate(js)
        await page.goto('https://www.chess.com/play/computer')
        t0 = time.time()
        while time.time() - t0 < 90 and not (await q("(document.querySelector('#fgr .status')||{}).textContent||''")).startswith(('Up to date', 'Best move')): await asyncio.sleep(0.2)
        await asyncio.sleep(3)
        await q(PROBE)
        await asyncio.sleep(10)
        idle = await q("[window.__mut, Math.round(window.__lt), window.__ltn]")
        lats = []
        await q("window.__lt = 0; window.__ltn = 0; window.__mut = 0")
        cdp = await ctx.new_cdp_session(page) if os.environ.get('PROFILE') else None
        if cdp: await cdp.send('Profiler.enable'); await cdp.send('Profiler.start')
        for k in range(10, 18):
            await page.evaluate(ADD, SANS[k]); t1 = time.time()
            while time.time() - t1 < 30 and await q(f"!document.querySelector('[data-node=\"0-{k}\"] .fgr-badge')"): await asyncio.sleep(0.05)
            lats.append(round(time.time() - t1, 2)); await asyncio.sleep(1.5)
        if cdp:
            prof = (await cdp.send('Profiler.stop'))['profile']
            nodes = {n['id']: n for n in prof['nodes']}; self_t = {}
            dt = prof['timeDeltas']; 
            for sid, d in zip(prof['samples'], dt):
                n = nodes[sid]; cf = n['callFrame']; k = f"{cf['functionName'] or '(anon)'} {cf['url'].split('/')[-1]}:{cf['lineNumber']}"; self_t[k] = self_t.get(k, 0) + d
            # inclusive by walking parents
            parent = {}
            for n in prof['nodes']:
                for c in n.get('children', []): parent[c] = n['id']
            inc = {}
            for sid, d in zip(prof['samples'], dt):
                seen = set(); x = sid
                while x is not None:
                    cf = nodes[x]['callFrame']; k = f"{cf['functionName'] or '(anon)'} {cf['url'].split('/')[-1]}:{cf['lineNumber']}"
                    if k not in seen: inc[k] = inc.get(k, 0) + d; seen.add(k)
                    x = parent.get(x)
            print('TOP self:', sorted(((round(v/1000), k) for k, v in self_t.items()), reverse=True)[:12])
            print('TOP incl content.js:', sorted(((round(v/1000), k) for k, v in inc.items() if 'content.js' in k), reverse=True)[:25])
        play = await q("[window.__mut, Math.round(window.__lt), window.__ltn]")
        print('idle 10 s: DOM changes', idle[0], '| long tasks', idle[2], f'({idle[1]} ms)')
        print('8 moves  : DOM changes', play[0], '| long tasks', play[2], f'({play[1]} ms)', '| label latency', lats)
        await ctx.close()
asyncio.run(main())
