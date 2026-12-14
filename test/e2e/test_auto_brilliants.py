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
        ctx=await p.chromium.launch_persistent_context('/tmp/fgr-ab', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging','--remote-debugging-port=9341'], viewport={'width':1400,'height':1000})
        b2=await p.chromium.connect_over_cdp('http://127.0.0.1:9341')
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
        await pg.click('#fgr [data-pt=brilliants]')
        for _ in range(60):
            await asyncio.sleep(2)
            t = await pg.evaluate("document.querySelector('#fgr .body').innerText")
            if '✓ Checked' in t: break
        print('AUTO', t[:700].replace(chr(10), ' | '))
        await ctx.close()
asyncio.run(main())
