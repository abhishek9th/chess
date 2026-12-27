// Copies the engine + libraries from node_modules into public/vendor.
// The 99 MB Stockfish network is split into ~20 MB parts so the site can be
// published on any static host (several reject files over 25 MB); the browser
// joins the parts back together before starting the engine.
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const nm = (p) => path.join(root, "node_modules", p);
const out = (p) => path.join(root, "public", "vendor", p);
const PART_SIZE = 20 * 1000 * 1000;

fs.mkdirSync(out("stockfish"), { recursive: true });
const files = [
  ["stockfish/bin/stockfish-19-single.js", "stockfish/stockfish-19-single.js"],
  ["stockfish/Copying.txt", "stockfish/COPYING.txt"], // GPL-3.0 licence, shipped with the engine
  ["chess.js/dist/esm/chess.js", "chess.js"],
  ["chessground/dist/chessground.min.js", "chessground.js"],
  ["chessground/assets/chessground.base.css", "chessground.base.css"],
  ["chessground/assets/chessground.brown.css", "chessground.brown.css"],
  ["chessground/assets/chessground.cburnett.css", "chessground.cburnett.css"],
];
for (const [from, to] of files) {
  fs.copyFileSync(nm(from), out(to));
  console.log("copied", to);
}

// Split the network.
const wasm = fs.readFileSync(nm("stockfish/bin/stockfish-19-single.wasm"));
const parts = [];
for (let i = 0, off = 0; off < wasm.length; i++, off += PART_SIZE) {
  const name = `stockfish-19-single.wasm.part${i}`;
  fs.writeFileSync(out(`stockfish/${name}`), wasm.subarray(off, off + PART_SIZE));
  parts.push(name);
}
fs.writeFileSync(out("stockfish/stockfish-19-single.parts.json"),
  JSON.stringify({ size: wasm.length, parts }, null, 2));
console.log(`split network into ${parts.length} parts (${(wasm.length / 1e6).toFixed(1)} MB)`);

// Remove files from older versions of this project that are no longer used.
for (const old of ["stockfish-19-single.wasm", "stockfish-19-lite-single.js", "stockfish-19-lite-single.wasm",
  "stockfish-19.js", "stockfish-19.wasm"]) {
  fs.rmSync(out(`stockfish/${old}`), { force: true });
}
