# Chess Game Review (Stockfish 19)

A post-game review site: load a game, Stockfish 19 analyses every move in your
browser, and each move is labelled **Brilliant, Great, Best, Excellent, Good,
Inaccuracy, Mistake, Miss, Blunder or Forced**. It also gives each player an accuracy score.

## Run it

Easiest: double-click **start.bat**. It installs everything the first time, starts the server and opens
http://localhost:5173. Don't open `public/index.html` directly: the page won't work from a file.

Or from a terminal:

```
npm install      # also copies the engine files into public/vendor
npm start        # http://localhost:5173
```

## Using it
- **Home page:** pick Chess.com or Lichess, enter your username and press *Show games*. The username is remembered, so next time your games show up right away. *Show older games* goes further back. You can also paste a PGN.
- **Game page:** click a game to open its review. A toppling-knight loader shows while it is analysed; a quick review appears in seconds and a deep (depth 20) pass then improves it. *← All games* goes back.
- **Better moves:** for every move, Stockfish checks the top 3 moves in the position before it. Moves that beat the one played are listed with their label and drawn as arrows in that label's colour. Hover a move to see only its arrow, or click it to try it on the board.
- Drag pieces to try your own moves (the board turns light blue); Esc goes back to the game.
- ← → step through the game, ↑ / Home jumps to the start, ↓ / End to the end, F flips the board. Piece sounds play as you step; 🔊 turns sound off.

## How moves are classified
Each eval is turned into a win probability. A move is graded by how much win probability it
loses compared with Stockfish's best move: under 2% is Excellent, under 5% Good, under 10% an Inaccuracy,
under 20% a Mistake, and more than that a Blunder.
- **Brilliant**: exactly Stockfish's best move, and a real sacrifice: in Stockfish's own best line the
  opponent takes material (you end up 2+ pawns down) and you don't win it straight back. Not given if you were
  already completely winning.
- **Great**: the only good move. The engine's second choice is at least 15% worse.
- **Miss**: your opponent just made a mistake and you didn't punish it.

The thresholds are in `public/js/review.js`.

## Publishing it as a website

The whole site is static: publish the **`public/`** folder on any static host
(GitHub Pages, Netlify, Vercel, Cloudflare Pages…). No server code, special headers or build step are needed. `server.js` is only for running it locally.

- The 99 MB Stockfish network ships as five ~20 MB files (`public/vendor/stockfish/*.part0-4`), because some hosts
  reject files over 25 MB. The browser downloads and joins them, and caches them for later visits.
- **Vercel:** push this folder to GitHub and import the repo in Vercel; `vercel.json` already sets everything
  (output folder `public`, long caching for the engine files). Vercel runs `npm install`, which rebuilds
  `public/vendor` (that folder is git-ignored, so the repo stays small).
- After changing the Stockfish version, run `npm install` (or `node scripts/copy-vendor.js`) to rebuild `public/vendor`.
- Desktops run up to 4 engines in parallel. Phones and devices with ≤4 GB of memory run 2, and ≤2 GB run 1.
- Stockfish is GPL-3.0 licensed. If you publish the site, keep its licence (`node_modules/stockfish/Copying.txt`)
  and offer the source code, for example by linking your repository.
