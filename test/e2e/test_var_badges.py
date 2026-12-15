# Variations already in chess.com's move list (nested, siblings) get their own analysis and badges, plus a move history in the panel.
import asyncio, json, os, re
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])
INJECT = """() => {
  const n = (id, c, san) => `<div class="node ${c}-move" data-node="${id}"><span class="node-highlight-content">${san}</span></div>`;
  const html = `<div class="vwrap" style="grid-column:1/-1;padding-left:14px"><div class="vline1">${n('1-0','black','Bxd6')}${n('1-1','white','Qe7')}
    <div class="nested" style="padding-left:14px">${n('3-0','white','Qxd6')}${n('3-1','black','cxd6')}</div>${n('1-2','black','Bxe7')}</div>
    <div class="vline2">${n('2-0','black','cxd6')}</div></div>`;
  const anchor = document.querySelector('[data-node="0-31"]').closest('.main-line-row');
  anchor.insertAdjacentHTML('afterend', html);
}"""
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-vb', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9343'], viewport={'width': 1400, 'height': 900})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9343')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))
        page = ctx.pages[0]
        page.on('console', lambda m: print('LOG', m.text[:160]) if 'error' in m.text.lower() else None)
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2}));localStorage.setItem('fgr:collapsed','false');localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=31')
        for _ in range(150):
            st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
            if st.startswith('Done') or 'cache' in st: break
            await asyncio.sleep(1)
        await page.evaluate(INJECT)
        for _ in range(90):
            b = await page.evaluate("""[...document.querySelectorAll('[data-node]')].filter(e=>!/^0-/.test(e.dataset.node)).map(e=>e.dataset.node+':'+((e.querySelector('.fgr-badge')||{}).title||'-').split(' — ')[0])""")
            if b and all(not x.endswith(':-') and 'analysing' not in x for x in b): break
            await asyncio.sleep(1)
        print('variation badges:', b)
        await page.click('#fgr [data-t=moves]'); await asyncio.sleep(1)
        print('moves tab:', (await page.evaluate("[...document.querySelectorAll('#fgr .vline')].map(e=>e.innerText.replace(/\\n/g,' '))")))
        await page.evaluate("document.querySelector('#fgr .body').scrollTop = 1e5")
        await page.screenshot(path='/tmp/var_badges.png')
        await ctx.close()
asyncio.run(main())
