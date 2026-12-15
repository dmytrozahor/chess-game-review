# Free Game Review (compatible with Chess.com)

A Chrome extension that reviews your **finished** chess.com games with a local Stockfish engine and draws the result on top of chess.com's game and analysis pages: every move gets a classification, both players get an accuracy score, and you get an eval graph, best-move arrows, a short explanation for each move and statistics across all your games.

Everything runs in your browser. The extension reads only the page and chess.com's public [Published-Data API](https://www.chess.com/news/view/published-data-api).

<p align="center"><img src="docs/img/game-review.png" alt="A blunder explained: best-move arrow, the opponent's winning reply, badges in the move list, accuracy and eval graph" width="900"></p>
<p align="center"><img src="docs/img/variation.png" alt="Trying your own move: the variation 17. Qe7 is analysed as a blunder that hangs the queen" width="900"></p>
<p align="center"><img src="docs/img/brilliant.png" alt="A brilliant queen sacrifice found by the review" width="900"></p>
<p align="center"><sub>Screenshots from a test run of a real game on a stand-in for chess.com's analysis page (the board and move list are mock-ups). The opponent's name is a placeholder.</sub></p>

## Features

**On a game page**: live and daily games, games against chess.com bots, and games from a set-up position (odds, custom positions), as soon as they are finished. Also on chess.com's own analysis board (`chess.com/analysis`): the moves you enter there are classified as you go, from the start position or from a position you set up

- **Move classifications** for both sides: Brilliant `!!`, Great `!`, Best, Excellent, Good, Book, Inaccuracy `?!`, Mistake `?`, Miss, Blunder `??`, shown as badges in chess.com's move list
- **Accuracy** per player, plus accuracy per phase (opening, middlegame, endgame)
- **Summary**: count of every classification per side
- **Eval bar** next to the board and an **eval graph** with coloured dots; click the graph to jump to a move
- **Move card** that follows the move selected on the board: classification, eval before → after, Win% lost, best move with its line, the top 3 engine alternatives, and a one-line reason ("Hangs the knight on f5", "Misses mate in 3", "Only move that holds the balance")
- **Arrows** on the board: the best move, and for mistakes the opponent's strongest reply
- **Move rating and training level**: each of your moves gets a rating badge for how hard it was to find (the lowest rating at which most players find a move this good; `<800` = weaker than a typical 800 player's move). Pick a training level (800–2400) to see what a player of that level would play in each position, a dashed arrow for their typical move, and a ▲ / ≈ / ▼ badge for moves above, at or below that level. Uses Stockfish's strength limiter with level-dependent search depth, so it is an approximation of human play, not a human-move model
- **Your own moves are analysed too**: play an alternative move on the analysis board and it gets its own classification, explanation, best line, arrows and eval bar, next to what was played in the game. You can keep going for several moves
- **Variations in the move list**: every move in chess.com's variations (also nested ones and ones loaded from a PGN) is analysed in the background and gets its own badge in the move list. The **Moves** tab lists each variation line with its badges as move history (click a move to jump to it), and the move card shows the line you are in
- **Play best move** (analysis only): the **▶ Play best** button makes the engine's best move on the board for the side to move, in reviews of finished games and on the analysis board. It follows chess.com's board orientation, so it works on flipped boards too. Never offered in games against bots or people
- **Navigation**: previous/next mistake (optionally only your own), key moments (biggest Win% swings)
- **Time**: time spent per move from the clock data; mistakes made with under 30 s left or after very fast moves are flagged
- **Export**: annotated PGN (classification, eval and best move as comments) to the clipboard or as a file
- **Light on the computer**: by default it uses half of your CPU cores (adjustable in Settings), analysis pauses while the tab is in the background, **Pause** stops everything (game analysis, move ratings, variations) until you press Continue, variations are analysed only after the game itself, and the engines are released when the review is done
- Results are cached, so a reviewed game opens instantly

**On a profile page** (`/member/<user>`), in three tabs

- **Account** (from chess.com's public profile and stats API, no engine needed): country, joined, last online, followers, membership and league; current and best rating with W/L/D for every time control, puzzle and Puzzle Rush bests; total finished games, games per month, W/D/L, current and best win streak, a rating-history chart per time control, best win, how games are won and lost, most played openings as White and Black with score, most frequent opponents, and activity by weekday
- **Brilliants** (the [Brilliant Counter](https://github.com/dmytrozahor/chesscom-brilliant-counter) view): brilliants, games, brilliants per 100 games and best period; a Week / Month / Quarter / Year table with win % overall vs. in games with a brilliant; click a period to list all its games with links to each brilliant move and to the review (optionally only games with a brilliant); breakdowns by time control, colour and opening; latest brilliants
- **Quality**: reviews all your finished games (**fast** mode at depth 12 or **full** mode) and shows, per week/month/quarter/year, games, win %, average accuracy and brilliants, great moves, inaccuracies, mistakes, blunders and misses per game; breakdowns by time control, colour, result, opening (where you blunder most), game phase and time pressure (< 1 min on your clock); worst blunders and lowest/highest accuracy games, each linking to the exact move
- **Automatic brilliant check**: while the panel is open, your latest games (20 by default) are checked for brilliants in the background. Only moves that leave material en prise go to the engine, so this costs about 1–3 seconds per game
- Filters (time control, colour, date range), **CSV export** of every classified move, pause and resume

<p align="center"><img src="docs/img/profile-stats.png" alt="Profile page: Account tab with ratings, history and rating chart; Brilliants tab with totals and per-month table" width="900"></p>

## Install

1. Download `free-game-review-extension.zip` from the [`dist/`](dist/) folder and unzip it (or clone the repository and use the [`extension/`](extension/) folder).
2. Open `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**. Select the unzipped folder.
3. Open one of your finished games on chess.com. In the panel's **Settings**, enter your chess.com username once.
4. For statistics, open `https://www.chess.com/member/<your-username>` and click **Scan all games**.

Works in Chrome and other Chromium browsers (Edge, Brave) with Manifest V3.

## Fair play and what the extension touches

- **Live analysis against bots (optional, off by default).** A switch in Settings turns on analysis *while* you play against chess.com's bots (Play → Computer): every move gets its label as you play, with eval bar and best-move arrow. While you play, it does as little as possible on the page: only new moves are analysed (depth 12, one engine kept warm), the move list is parsed only when it changes, nothing is redrawn while nothing changes, and move ratings wait until the game is over. **💡 Show best** adds a blue arrow for the best move in the current position (also on analysis pages). It is never available in games against people (live, daily or custom challenges).
- **Finished games only.** A game against a person is reviewed only after it has been found in the public game archive, which lists finished games only, and its PGN has a result. Games against bots are not in the archive; they are read from the page once it shows a result. On `/game/...` pages the extension stays invisible until then. It never runs on `/play`, puzzles or lessons.
- **Read-only, except one button.** It reads the move list, the selected move and the board position from the page; navigation uses `?move=<ply>` links. The only thing it ever does on chess.com's board is **▶ Play best**, when you press it, and only on the analysis board or in the review of a finished game. A small helper in the page refuses the request on every other page (play, puzzles, lessons, live games, bot games).
- **No premium features.** It does not call chess.com's Game Review or any premium endpoint and does not change chess.com's own UI. The review is computed from scratch with its own engine.
- **Engine:** Stockfish 19 lite (WASM, GPL v3), bundled in the extension and run in an offscreen extension page. If that fails, it falls back to an in-page worker, then to the engine file chess.com serves for its free analysis board.

## How moves are classified

Win% from the engine's centipawn score (mover's point of view):
`W = 50 + 50 · (2 / (1 + e^(−0.00368208 · cp)) − 1)`; mate counts as 100 / 0.
**Loss** = Win%(best move) − Win%(played move).

| Class | Rule (defaults, all adjustable in Settings) |
|---|---|
| Book | the position is in the opening book (lichess opening database), from move 1 without a break |
| Brilliant | a real sacrifice (static exchange ≥ 1 pawn, x-rays, legal first capture) that is the engine's best move or within 40 cp of it, played when not already +8 or more and not worse than −1 afterwards; mating sacrifices always count |
| Great | (near-)best and the only good move: the second-best line is ≥ 10 Win% worse and changes the expected result (win / draw / loss); or it turns the game after an opponent's mistake. Recaptures, obvious captures, check evasions and mates are excluded |
| Best | the engine's top move (also: the only legal move, checkmate) |
| Excellent / Good | Loss ≤ 2 / ≤ 5 |
| Inaccuracy / Mistake / Blunder | Loss ≤ 10 / ≤ 20 / > 20 |
| Miss | after an opponent's mistake or blunder, a move that lets ≥ 10 Win% slip without being a blunder itself |

**Accuracy** per move = `103.1668 · e^(−0.04354 · loss) − 3.1669` (0–100). Game accuracy is the mean of a volatility-weighted mean and the harmonic mean of the move accuracies, as on lichess.

**Phases:** opening while in book or up to move 12 with most pieces on the board; endgame with six or fewer queens, rooks, bishops and knights in total.

### Validation

`test/` contains 12 brilliant moves that chess.com's own Game Review awarded, plus four complete games. With Stockfish 19 lite at depth 16 the rules above recover **9 of the 12** brilliants. The three misses are a deep deflection (…Nf2+), a sacrifice played at +8.01 (just above the +8 limit) and a position where Stockfish prefers a different move.

### Where results can differ from chess.com

chess.com does not publish its exact rules, so this is an approximation:

- chess.com uses a different engine setup and depth, so evals differ by a few centipawns and borderline moves can land one class apart.
- **Brilliant** and **Great** are calibrated heuristics; deep tactics (deflections, quiet sacrifices) can be missed.
- **Accuracy** tends to come out a few points lower than chess.com's, mainly in games with large swings.
- **Book** uses the lichess opening database, which differs from chess.com's.

## Development

```bash
npm install          # Stockfish 19 (npm "stockfish") for the Node tests and the bundled engine files
npm run build        # builds extension/content.js from lib/ and src/
npm test             # analyses the test games with Stockfish (depth 16) and prints the regression result
npm run package      # builds and zips the extension into dist/
```

| Path | Contents |
|---|---|
| `lib/core.js` | pure classifier: Win%, classifications, brilliant rule, accuracy, phases, explanations, PGN export |
| `src/ui.js` | content script: game lookup, engine pool, overlay, profile statistics |
| `extension/` | Manifest V3 extension (background worker, offscreen engine host, bundled Stockfish) |
| `data/`, `build-book.js`, `lib/book.json` | opening book |
| `test/` | Node regression test with real Stockfish; `test/e2e/` Playwright tests on mock pages |

## License

[MIT](LICENSE) © 2026 Dmytro Zahorodnii. Bundled third-party components keep their own licenses: Stockfish (GPL v3), chess.js (BSD-2-Clause), lichess opening data (CC0). See [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).

Not affiliated with or endorsed by Chess.com. "Chess.com" is a trademark of its owner and is used here only to describe compatibility.
