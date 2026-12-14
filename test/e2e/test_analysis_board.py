# chess.com's standalone analysis board: moves entered from the start and from a set-up position get classified.
import asyncio, os, re, subprocess
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SETUP = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1'  # back-rank mate in one
def mock(sans='', fen=''):
    env = dict(os.environ, SANS=sans, FEN=fen)
    return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(len(sans.split()) - 1)], text=True, env=env)
PAGES = {'std': mock('d4 d5 c3'), 'setup': mock('', SETUP)}
ADD = """([from, to, san]) => { const b = document.querySelector('wc-chess-board');
  b.querySelectorAll('.square-' + to).forEach((e) => e.remove()); const p = b.querySelector('.square-' + from);
  p.classList.replace('square-' + from, 'square-' + to); b.querySelector('[data-sq="' + to + '"]').appendChild(p);
  document.querySelector('wc-simple-move-list').insertAdjacentHTML('beforeend', `<div class="main-line-row"><div class="node white-move" data-node="0-0"><span class="node-highlight-content selected">${san}</span></div></div>`); }"""
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-board', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9344'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9344')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        which = {'v': 'std'}
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=PAGES[which['v']]))
        page = ctx.pages[0]; L = []; page.on('console', lambda m: L.append(m.text))
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2,moveRatings:false}));localStorage.setItem('fgr:collapsed','false');")
        q = lambda js: page.evaluate(js)
        async def wait_done():
            for _ in range(60):
                st = await q("(document.querySelector('#fgr .status')||{}).textContent||''")
                if st.startswith('Done'): return st
                await asyncio.sleep(1)
            return st
        await page.goto('https://www.chess.com/analysis'); st = await wait_done()
        print('STANDARD  ->', await q("(document.querySelector('#fgr header b')||{}).textContent||'no panel'"), '|', st[:30], '| badges:', await q("[...document.querySelectorAll('.fgr-badge')].map(b=>b.title.split(' —')[0]).join(', ')"))
        which['v'] = 'setup'
        await page.goto('https://www.chess.com/analysis'); await wait_done()
        print('SETUP, no moves ->', await q("(document.querySelector('#fgr header b')||{}).textContent||'no panel'"))
        await page.evaluate(ADD, ['41', '48', 'Rd8#'])
        for _ in range(60):
            await asyncio.sleep(1)
            c = await q("(document.querySelector('#fgr .card')||{}).innerText||''")
            if 'Rd8#' in c: break
        print('SETUP after Rd8# ->', c[:120].replace('\n', ' | '), '| badge:', await q("(document.querySelector('.fgr-badge')||{}).title||'none'"))
        print('logs:', [l[:150] for l in L if 'fgr' in l][-3:])
        await ctx.close()
asyncio.run(main())
