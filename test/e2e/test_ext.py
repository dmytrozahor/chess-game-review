import json, os, sys, time, asyncio
from playwright.async_api import async_playwright
ROOT=os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
G=[g for g in json.load(open(f'{ROOT}/test/games.json')) if g['uuid'].startswith('80442e6a')][0]
GAME_ID='173625551308'
sans=G['moves'].split()
pgn_moves=' '.join((f"{i//2+1}. " if i%2==0 else '')+s+f" {{[%clk 0:0{9-i//12}:{(59-i)%60:02d}]}}" for i,s in enumerate(sans))
PGN=f'[Event "Live Chess"]\n[Site "Chess.com"]\n[White "dzahorodnij"]\n[Black "opponent"]\n[Result "1-0"]\n[TimeControl "600"]\n\n{pgn_moves} 1-0'
GAME={"url":f"https://www.chess.com/game/live/{GAME_ID}","pgn":PGN,"time_class":"rapid","rules":"chess","end_time":1787868929,
      "uuid":G['uuid'],"eco":"https://www.chess.com/openings/Queens-Pawn-Opening-1...d5-2.c3",
      "white":{"username":"dzahorodnij","rating":1200,"result":"win"},"black":{"username":"opponent","rating":1190,"result":"checkmated"}}
ARCH={"archives":["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]}
nodes=''.join(f'<div class="node {"white" if i%2==0 else "black"}-move" data-node="0-{i}"><span class="node-highlight-content{" selected" if i==int(sys.argv[1] if len(sys.argv)>1 else 42) else ""}">{s}</span></div>' for i,s in enumerate(sans))
FLIPCLS=' flipped' if os.environ.get('FLIP') else ''
PAGE=f'''<!doctype html><html><head><title>mock analysis</title></head><body style="background:#312e2b;margin:0">
<div style="display:flex;gap:40px;padding:40px"><wc-chess-board class="board{FLIPCLS}" style="display:block;width:560px;height:560px;background:repeating-conic-gradient(#769656 0 25%,#eeeed2 0 50%) 0 0/140px 140px"></wc-chess-board>
<div><div class="user-username-component">dzahorodnij</div><div class="user-username-component">opponent</div>
<wc-simple-move-list style="display:block;width:220px;color:#fff;font:14px sans-serif">{nodes}</wc-simple-move-list></div></div></body></html>'''
async def main():
    os.environ['PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS']='1'
    async with async_playwright() as p:
        ctx=await p.chromium.launch_persistent_context('/tmp/fgr-profile', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging','--remote-debugging-port=9334'], viewport={'width':1400,'height':900})
        b2=await p.chromium.connect_over_cdp('http://127.0.0.1:9334')
        print('ext', await (await b2.new_browser_cdp_session()).send('Extensions.loadUnpacked',{'path':f'{ROOT}/extension'}))
        async def api(route):
            u=route.request.url
            body=ARCH if u.endswith('/archives') else {"games":[GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(body))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route('https://www.chess.com/**', lambda r: r.fulfill(status=200, content_type='text/html', body=PAGE))
        page=ctx.pages[0] if ctx.pages else await ctx.new_page()
        logs=[]
        page.on('console', lambda m: logs.append(m.text))
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2}))")
        await page.goto(os.environ.get('URL') or f'https://www.chess.com/analysis/game/live/{GAME_ID}?move={sys.argv[1] if len(sys.argv)>1 else 42}&tab=analysis')
        t0=time.time()
        while time.time()-t0<int(os.environ.get('WAIT','240')):
            st=await page.evaluate("(()=>{const s=document.querySelector('#fgr .status');return s?s.textContent:null})()")
            if st and (st.startswith('Done') or 'Error' in st or 'loaded from cache' in st): break
            await asyncio.sleep(2)
        print('PANEL:', await page.evaluate("!!document.getElementById('fgr')"), 'WORKERS:', len(ctx.service_workers)); print('STATUS:', st, f'({time.time()-t0:.0f}s)')
        await asyncio.sleep(1.5)
        print('BADGES:', await page.evaluate("document.querySelectorAll('.fgr-badge').length"), '/', len(sans))
        print('BADGE@42:', await page.evaluate("(()=>{const b=document.querySelector('[data-node=\"0-42\"] .fgr-badge');return b&&b.title})()"))
        print('CARD:', await page.evaluate("(()=>{const c=document.querySelector('#fgr .card');return c&&c.innerText.slice(0,400)})()"))
        print('ACC:', await page.evaluate("[...document.querySelectorAll('#fgr .acc strong')].map(x=>x.textContent)"))
        print('EVALBAR-STYLE:', await page.evaluate("(()=>{const i=document.querySelector('#fgr-evalbar i'),b=document.querySelector('#fgr-evalbar b');return [i.style.height,i.style.top,i.style.bottom,b.textContent,b.style.top,b.style.bottom]})()"))
        print('OVERLAY:', await page.evaluate("(()=>{const o=document.getElementById('fgr-overlay');return o?o.innerHTML.length:0})()"), 'EVALBAR:', await page.evaluate("!!document.getElementById('fgr-evalbar')"))
        await page.screenshot(path=f'{ROOT}/test/e2e/shot.png')
        for l in logs:
            if 'fgr' in l.lower() or 'error' in l.lower(): print('LOG', l[:200])
        await ctx.close()
asyncio.run(main())
