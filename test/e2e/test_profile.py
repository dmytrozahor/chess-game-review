import json, os, time, asyncio
from playwright.async_api import async_playwright
ROOT=os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
games=json.load(open(f'{ROOT}/test/games.json'))[:5]
def mk(g,i):
    sans=g['moves'].split() if 'moves' in g else None
    w,b=('dzahorodnij','opp%d'%i) if g['me']=='w' else ('opp%d'%i,'dzahorodnij')
    body=' '.join((f"{k//2+1}. " if k%2==0 else '')+s for k,s in enumerate(sans))
    pgn=f'[White "{w}"]\n[Black "{b}"]\n[Result "*"]\n[TimeControl "600"]\n\n{body} 1-0'.replace('[Result "*"]','[Result "1-0"]')
    return {"url":f"https://www.chess.com/game/live/{1000+i}","pgn":pgn,"time_class":"rapid","rules":"chess","end_time":1787868929+i*86400*9,"uuid":g['uuid'],
      "eco":"https://www.chess.com/openings/Queens-Pawn-Opening","white":{"username":w,"result":"win" if g['me']=='w' else "checkmated"},"black":{"username":b,"result":"checkmated" if g['me']=='w' else "win"}}
GAMES=[mk(g,i) for i,g in enumerate(games)]
import re
for i,x in enumerate(GAMES): x['white']['rating']=1180+i*9; x['black']['rating']=1175+i*7
PLAYER={"username":"dzahorodnij","url":"https://www.chess.com/member/dzahorodnij","country":"https://api.chess.com/pub/country/DE","joined":1741219200,"last_online":int(time.time())-3600,"followers":12,"status":"premium","league":"Silver","is_streamer":False,"verified":False}
STATS={"chess_rapid":{"last":{"rating":1224,"date":1797000000},"best":{"rating":1301,"date":1790000000,"game":"https://www.chess.com/game/live/1"},"record":{"win":1012,"loss":958,"draw":71}},"chess_blitz":{"last":{"rating":876,"date":1796000000},"best":{"rating":950,"date":1780000000,"game":"https://www.chess.com/game/live/2"},"record":{"win":40,"loss":45,"draw":3}},"tactics":{"highest":{"rating":1850,"date":1}},"puzzle_rush":{"best":{"total_attempts":30,"score":27}}}
async def main():
    async with async_playwright() as p:
        ctx=await p.chromium.launch_persistent_context('/tmp/fgr-pp', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging','--remote-debugging-port=9335'], viewport={'width':1400,'height':1000})
        b2=await p.chromium.connect_over_cdp('http://127.0.0.1:9335')
        bs=await b2.new_browser_cdp_session(); await bs.send('Extensions.loadUnpacked',{'path':f'{ROOT}/extension'})
        async def api(route):
            u=route.request.url
            if u.endswith('/archives'): d={"archives":["https://api.chess.com/pub/player/dzahorodnij/games/2026/08","https://api.chess.com/pub/player/dzahorodnij/games/2026/09","https://api.chess.com/pub/player/dzahorodnij/games/2026/10"]}
            elif u.endswith('/stats'): d=STATS
            elif re.search(r'/player/[^/]+$', u): d=PLAYER
            else:
                m=u.split('/')[-1]; d={"games":[x for x in GAMES if time.strftime('%m', time.gmtime(x['end_time']))==m]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route('https://www.chess.com/**', lambda r: r.fulfill(status=200, content_type='text/html', body='<!doctype html><html><body style="background:#312e2b"><h1>profile</h1></body></html>'))
        pg=ctx.pages[0]; logs=[]; pg.on('console', lambda m: logs.append(m.text))
        await pg.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',workers:2,batchMode:'fast'}))")
        await pg.goto('https://www.chess.com/member/dzahorodnij'); await asyncio.sleep(2)
        print('PANEL', await pg.evaluate("!!document.getElementById('fgr')"), [l[:300] for l in logs])
        await pg.evaluate("localStorage.setItem('fgr:collapsed','false')"); await pg.reload(); await asyncio.sleep(4)
        await pg.screenshot(path=f'{ROOT}/test/e2e/account.png'); print('ACCOUNT', (await pg.evaluate("document.querySelector('#fgr .body').innerText"))[:600].replace(chr(10),' | '))
        await pg.click('#fgr [data-pt=brilliants]'); await asyncio.sleep(0.5)
        await pg.click('#fgr [data-a=scan]'); t0=time.time()
        while time.time()-t0<200:
            st=await pg.evaluate("document.querySelector('#fgr .status').textContent")
            if st.startswith('Done') or st.startswith('Error'): break
            await asyncio.sleep(2)
        print('STATUS', st, f'{time.time()-t0:.0f}s')
        await asyncio.sleep(1)
        print('BRIL', (await pg.evaluate("document.querySelector('#fgr .body').innerText"))[:900].replace(chr(10),' | '))
        await pg.screenshot(path=f'{ROOT}/test/e2e/brilliants.png')
        await pg.click('#fgr [data-p]'); await asyncio.sleep(0.5); await pg.screenshot(path=f'{ROOT}/test/e2e/period.png')
        print('PERIOD', (await pg.evaluate("document.querySelector('#fgr .body').innerText"))[300:900].replace(chr(10),' | '))
        await pg.click('#fgr [data-pt=quality]'); await asyncio.sleep(0.5); await pg.screenshot(path=f'{ROOT}/test/e2e/profile.png')
        os.makedirs('/tmp/dl',exist_ok=True); await bs.send('Browser.setDownloadBehavior',{'behavior':'allow','downloadPath':'/tmp/dl'})
        await pg.click('#fgr [data-a=csv]'); await asyncio.sleep(3)
        import glob; fs=glob.glob('/tmp/dl/*.csv'); print('CSV files', fs)
        if fs: lines=open(fs[0]).read().splitlines(); print('CSV rows', len(lines)); print(lines[0]); print(lines[1][:250])
        await pg.screenshot(path=f'{ROOT}/test/e2e/profile.png', full_page=False)
        for l in logs:
            if 'error' in l.lower() or 'failed' in l.lower(): print('LOG', l[:300])
        await ctx.close()
asyncio.run(main())
