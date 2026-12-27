// Turns raw Stockfish output into a game review: move classifications,
// accuracy and explanations. Classification is based on "expected points"
// (win probability, 0..1) lost compared with the engine's best move.
import { Chess } from "../vendor/chess.js";

export const CLASSES = {
  brilliant:  { label: "Brilliant",  symbol: "!!", color: "#1baaa6" },
  great:      { label: "Great",      symbol: "!",  color: "#5b8baf" },
  best:       { label: "Best",       symbol: "★",  color: "#81b64c" },
  excellent:  { label: "Excellent",  symbol: "✓",  color: "#98bc49" },
  good:       { label: "Good",       symbol: "✓",  color: "#95af8a" },
  inaccuracy: { label: "Inaccuracy", symbol: "?!", color: "#f7c045" },
  mistake:    { label: "Mistake",    symbol: "?",  color: "#e58f2a" },
  miss:       { label: "Miss",       symbol: "✗",  color: "#ee6b55" },
  blunder:    { label: "Blunder",    symbol: "??", color: "#ca3431" },
  forced:     { label: "Forced",     symbol: "□",  color: "#97a1a8" },
};
export const SUMMARY_ORDER = ["brilliant", "great", "best", "excellent", "good",
  "inaccuracy", "mistake", "miss", "blunder"];

const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 99 };
const MATE_CP = 10000;

// Score (side-to-move POV) -> centipawns, mates mapped to huge values.
function lineCp(line) {
  if (!line) return 0;
  if (line.mate !== null && line.mate !== undefined) {
    if (line.mate === 0) return -MATE_CP;
    return Math.sign(line.mate) * (MATE_CP - Math.abs(line.mate) * 10);
  }
  return line.cp ?? 0;
}
// Win probability (0..1) for a cp score — same curve lichess uses.
export const winProb = (cp) => 1 / (1 + Math.exp(-0.00368208 * cp));

function uciToMove(uci) {
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined };
}
export function pvToSan(fen, pv, max = 8) {
  const g = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, max)) {
    try { out.push(g.move(uciToMove(uci)).san); } catch { break; }
  }
  return out;
}

// How much material (in pawns) the side to move in `fen` can win immediately
// with a single capture (very small static-exchange check).
function bestImmediateGain(fen, onlySquare = null) {
  let g;
  try { g = new Chess(fen); } catch { return 0; }
  let best = 0;
  for (const m of g.moves({ verbose: true })) {
    if (!m.captured || (onlySquare && m.to !== onlySquare)) continue;
    const v = VALUES[m.captured];
    const attacker = VALUES[m.piece];
    g.move(m);
    const defended = g.moves({ verbose: true }).some((x) => x.to === m.to && x.captured);
    g.undo();
    const gain = defended ? v - attacker : v;
    if (gain > best) best = gain;
  }
  return best;
}

// Desperado: the moving piece was already en prise before it moved, so
// giving it up isn't really a sacrifice.
function isDesperado(move) {
  if (new Chess(move.before).inCheck()) return false;
  const parts = move.before.split(" ");
  parts[1] = parts[1] === "w" ? "b" : "w";
  parts[3] = "-";
  return bestImmediateGain(parts.join(" "), move.from) >= 2;
}

// Material (pawns) of `color` minus the opponent's, kings excluded.
function materialBalance(g, color) {
  let sum = 0;
  for (const row of g.board()) for (const p of row) {
    if (p && p.type !== "k") sum += (p.color === color ? 1 : -1) * VALUES[p.type];
  }
  return sum;
}

// A real sacrifice, confirmed by Stockfish's own best line after the move:
// the opponent actually takes material (you end up at least 2 pawns down) and
// you don't simply win it straight back on the next move.
// Returns the size of the sacrifice in pawns, or 0.
function pvSacrifice(move, pvAfter) {
  if (!pvAfter?.length || isDesperado(move)) return 0;
  const g = new Chess(move.after);
  const ref = materialBalance(new Chess(move.before), move.color);
  let reply;
  try { reply = g.move(uciToMove(pvAfter[0])); } catch { return 0; }
  if (!reply.captured) return 0; // opponent declines: nothing was given up
  const d1 = materialBalance(g, move.color) - ref;
  if (d1 > -2) return 0;
  if (pvAfter[1]) {
    try { g.move(uciToMove(pvAfter[1])); } catch { return 0; }
    const d2 = materialBalance(g, move.color) - ref;
    if (d2 > -1 && !g.isCheckmate()) return 0; // just a trade, material came back
  }
  return -d1;
}

function terminalLine(fen) {
  const g = new Chess(fen);
  if (g.isCheckmate()) return { cp: null, mate: 0, pv: [], move: null };
  if (g.isDraw() || g.isStalemate()) return { cp: 0, mate: null, pv: [], move: null };
  return null;
}

export function isTerminal(fen) { return terminalLine(fen) !== null; }

// moves: chess.js verbose history (with before/after fens)
// results: engine result per position (index 0 = start, i+1 = after move i)
// ---------- game rating: the strength you played at in this game ----------
// An estimate, not your real rating. It blends two signals:
//  - absolute: your accuracy placed on a rating scale (typical accuracy per level)
//  - relative: starting from the two players' real ratings, you move up by how
//    much more accurately than your opponent you played (and they move down).
//    This keeps blitz scrambles from making strong players look weak.
// One game is noisy, so short games (fewer than MIN_RATED_MOVES moves) get none.
export const MIN_RATED_MOVES = 8;
const ACC_TO_RATING = [[40, 200], [55, 600], [65, 1000], [72, 1300], [76, 1500], [80, 1800], [83, 2050],
  [86, 2300], [88, 2500], [90, 2700], [92, 2900], [94, 3100], [97, 3350], [100, 3500]];
const ELO_PER_ACC_POINT = 40;   // relative part: rating gap per point of accuracy gap
const MAX_SWING = 600;          // …capped at ±600 from the players' average
function interp(table, x) {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    const [x1, y1] = table[i], [x0, y0] = table[i - 1];
    if (x <= x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return table[table.length - 1][1];
}
const round10 = (r) => Math.round(Math.max(100, Math.min(3500, r)) / 10) * 10;

// summary: buildReview's summary. whiteElo / blackElo: real ratings if known.
export function gameRatings(summary, whiteElo, blackElo) {
  const out = { w: null, b: null };
  if (summary.w.moves < MIN_RATED_MOVES || summary.b.moves < MIN_RATED_MOVES) return out;
  const abs = { w: interp(ACC_TO_RATING, summary.w.accuracy), b: interp(ACC_TO_RATING, summary.b.accuracy) };
  if (whiteElo && blackElo) {
    const mid = (whiteElo + blackElo) / 2;
    const swing = Math.max(-MAX_SWING, Math.min(MAX_SWING, (ELO_PER_ACC_POINT * (summary.w.accuracy - summary.b.accuracy)) / 2));
    out.w = round10(0.5 * (mid + swing) + 0.5 * abs.w);
    out.b = round10(0.5 * (mid - swing) + 0.5 * abs.b);
  } else {
    out.w = round10(abs.w);
    out.b = round10(abs.b);
  }
  return out;
}

export function buildReview(moves, results) {
  const positions = [moves[0]?.before, ...moves.map((m) => m.after)];
  const evals = positions.map((fen, i) => {
    const term = terminalLine(fen);
    const res = term ? { lines: [term] } : results[i];
    const stm = fen.split(" ")[1];
    const top = res?.lines?.[0];
    const cpStm = lineCp(top);
    const sign = stm === "w" ? 1 : -1;
    return {
      fen, stm, lines: res?.lines || [],
      cpWhite: sign * cpStm,
      mateWhite: top?.mate != null ? sign * top.mate : null,
      wpWhite: winProb(sign * cpStm),
      terminal: !!term,
    };
  });

  const review = moves.map((move, i) => {
    const before = evals[i];
    const after = evals[i + 1];
    const mover = move.color;
    const pov = (wpWhite) => (mover === "w" ? wpWhite : 1 - wpWhite);
    const best = before.lines[0];
    const second = before.lines[1];
    const playedUci = move.from + move.to + (move.promotion || "");
    const isBest = best && best.move === playedUci;

    const epBest = best ? pov(before.wpWhite) : 0.5;
    const epPlayed = isBest ? epBest : pov(after.wpWhite);
    const loss = Math.max(0, epBest - epPlayed);
    const epSecond = second ? winProb(lineCp(second)) : null; // stm == mover

    const legal = new Chess(move.before).moves().length;
    let cls;
    if (legal === 1) cls = "forced";
    else if (isBest || loss < 0.02) cls = isBest ? "best" : "excellent";
    else if (loss < 0.05) cls = "good";
    else if (loss < 0.10) cls = "inaccuracy";
    else if (loss < 0.20) cls = "mistake";
    else cls = "blunder";

    // Upgrades for top moves.
    if (cls === "best" || cls === "excellent") {
      const prev = moves[i - 1];
      // Trading back material in a capture sequence is rarely "great".
      const obviousRecapture = prev?.captured && move.captured;
      // Brilliant needs: exactly the engine's best move, a sacrifice that holds
      // up in Stockfish's best line, and not ending up worse off.
      const sac = isBest && epPlayed >= 0.5 ? pvSacrifice(move, after.lines[0]?.pv) : 0;
      // Mover has a forced mate after the move (mate score in mover's favour).
      const mateAfter = after.mateWhite !== null && after.mateWhite !== 0 &&
        Math.sign(after.mateWhite) === (mover === "w" ? 1 : -1);
      // Not brilliant if you were already completely winning — unless the
      // sacrifice is big (rook/queen) and forces mate.
      if (sac && (epBest < 0.92 || (sac >= 5 && mateAfter))) {
        cls = "brilliant";
      } else if (isBest && epSecond !== null && epBest - epSecond >= 0.15 &&
                 epBest >= 0.35 && !obviousRecapture && !move.san.includes("#")) {
        cls = "great";
      }
    }

    const accuracy = Math.min(100, Math.max(0,
      103.1668 * Math.exp(-0.04354 * (epBest * 100 - epPlayed * 100)) - 3.1669));

    return {
      ply: i + 1, move, cls, loss, epBest, epPlayed, accuracy, playedUci,
      bestUci: best?.move || null,
      bestSan: best ? pvToSan(move.before, [best.move], 1)[0] : null,
      bestLineSan: best ? pvToSan(move.before, best.pv, 8) : [],
      evalBefore: before, evalAfter: after,
    };
  });

  // "Miss": opponent just erred and you failed to punish it.
  review.forEach((r, i) => {
    const prev = review[i - 1];
    if (prev && ["mistake", "blunder"].includes(prev.cls) &&
        ["mistake", "blunder", "inaccuracy"].includes(r.cls) && r.loss >= 0.10 && r.epBest >= 0.65) {
      r.cls = "miss";
    }
  });

  const summary = { w: {}, b: {} };
  for (const side of ["w", "b"]) {
    const mine = review.filter((r) => r.move.color === side);
    for (const k of Object.keys(CLASSES)) summary[side][k] = mine.filter((r) => r.cls === k).length;
    const accs = mine.map((r) => r.accuracy);
    const mean = accs.length ? accs.reduce((a, b) => a + b, 0) / accs.length : 0;
    const harm = accs.length ? accs.length / accs.reduce((a, b) => a + 1 / Math.max(b, 1), 0) : 0;
    summary[side].accuracy = (mean + harm) / 2;

    // Average centipawn loss (evals capped at ±10 pawns, so already-decided
    // positions and mate scores don't swamp the average).
    const cap = (cp) => Math.max(-1000, Math.min(1000, cp));
    const sign = side === "w" ? 1 : -1;
    const losses = mine.map((r) => Math.max(0, sign * (cap(r.evalBefore.cpWhite) - cap(r.evalAfter.cpWhite))));
    summary[side].acpl = losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0;
    summary[side].moves = mine.length;
  }

  return { evals, review, summary };
}

export function describe(r) {
  const c = CLASSES[r.cls];
  const san = r.move.san;
  const bestTxt = r.bestSan && r.bestSan !== san ? ` The best move was ${r.bestSan}.` : "";
  switch (r.cls) {
    case "brilliant": return `${san} is brilliant! A strong sacrifice that the engine approves of.`;
    case "great": return `${san} is a great move — the only move that keeps your position.`;
    case "best": return `${san} is the best move.`;
    case "excellent": return `${san} is excellent — almost as good as the engine's top choice.${bestTxt}`;
    case "good": return `${san} is a good move.${bestTxt}`;
    case "forced": return `${san} was forced — the only legal move.`;
    case "inaccuracy": return `${san} is an inaccuracy.${bestTxt}`;
    case "mistake": return `${san} is a mistake.${bestTxt}`;
    case "miss": return `${san} is a miss — you didn't punish your opponent's error.${bestTxt}`;
    case "blunder": return `${san} is a blunder.${bestTxt}`;
    default: return `${san}: ${c.label}`;
  }
}

export function formatEval(e) {
  if (e.terminal && e.mateWhite === 0) return e.stm === "w" ? "0-1" : "1-0";
  if (e.mateWhite !== null && e.mateWhite !== undefined) {
    return `${e.mateWhite > 0 ? "" : "-"}M${Math.abs(e.mateWhite)}`;
  }
  const v = e.cpWhite / 100;
  return (v > 0 ? "+" : "") + v.toFixed(2);
}

// Ranks the engine's top lines from one position (MultiPV, side-to-move POV)
// and labels each as if it had been played: Best / Great / Brilliant for the
// top move, Excellent / Good / … for the others, by win chance lost vs the top.
export function rankAlternatives(fenBefore, lines) {
  const stm = fenBefore.split(" ")[1];
  const sign = stm === "w" ? 1 : -1;
  const valid = (lines || []).filter((l) => l?.move).sort((a, b) => lineCp(b) - lineCp(a));
  if (!valid.length) return [];
  const ep = valid.map((l) => winProb(lineCp(l)));
  const epBest = ep[0];
  return valid.map((l, i) => {
    let move;
    try { move = new Chess(fenBefore).move(uciToMove(l.move)); } catch { return null; }
    const loss = Math.max(0, epBest - ep[i]);
    let cls = i === 0 ? "best" : loss < 0.02 ? "excellent" : loss < 0.05 ? "good"
      : loss < 0.10 ? "inaccuracy" : loss < 0.20 ? "mistake" : "blunder";
    if (i === 0) {
      const sac = ep[0] >= 0.5 ? pvSacrifice(move, l.pv.slice(1)) : 0;
      const mateFor = l.mate !== null && l.mate > 0;
      if (sac && (epBest < 0.92 || (sac >= 5 && mateFor))) cls = "brilliant";
      else if (valid[1] && epBest - ep[1] >= 0.15 && epBest >= 0.35 && !move.san.includes("#")) cls = "great";
    }
    const evalText = l.mate !== null && l.mate !== undefined
      ? `${sign * l.mate > 0 ? "" : "-"}M${Math.abs(l.mate)}`
      : `${sign * l.cp > 0 ? "+" : ""}${((sign * l.cp) / 100).toFixed(2)}`;
    return {
      uci: l.move, san: move.san, from: move.from, to: move.to, cls, ep: ep[i], loss, evalText,
      lineSan: pvToSan(fenBefore, l.pv, 6),
    };
  }).filter(Boolean);
}
