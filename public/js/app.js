import { Chess } from "../vendor/chess.js";
import { Chessground } from "../vendor/chessground.js";
import { EnginePool, createEngine } from "./engine.js";
import { playRipple, playMove, moveSoundKind, soundEnabled, setSoundEnabled } from "./sound.js";
import { buildReview, CLASSES, SUMMARY_ORDER, MIN_RATED_MOVES, gameRatings, describe, formatEval, isTerminal, pvToSan, rankAlternatives } from "./review.js";

const $ = (id) => document.getElementById(id);
const SAMPLE_PGN = `[Event "Paris Opera"]
[Site "Paris FRA"]
[Date "1858.11.02"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7
8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7
14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;

// Always the strongest setup: full Stockfish 19 NNUE at a fixed high depth.
const DEPTH = 20;
const ALT_DEPTH = 14;       // depth for the "was there a second good move?" check
const QUICK_DEPTH = 12;     // first pass, so the review shows up within seconds
const QUICK_ALT_DEPTH = 10;
// Time caps per position (ms): a few positions near mate can make a fixed-depth
// search explode; the cap keeps one position from holding up the whole review.
const QUICK_MAX_MS = 1500;
const DEEP_MAX_MS = 8000;

// Engine results are saved in the browser, so reopening a game you already
// reviewed (or one sharing opening positions with it) is instant.
function persistentCache() {
  const mem = new Map();
  const k = (key) => "sf19:" + key;
  return {
    has: (key) => mem.has(key) || localStorage.getItem(k(key)) !== null,
    get(key) {
      if (!mem.has(key)) {
        try { const v = JSON.parse(localStorage.getItem(k(key))); if (v != null) mem.set(key, v); } catch {}
      }
      return mem.get(key);
    },
    set(key, val) {
      mem.set(key, val);
      try { localStorage.setItem(k(key), JSON.stringify(val)); }
      catch { // storage full: drop old entries and keep going
        Object.keys(localStorage).filter((x) => x.startsWith("sf19:")).slice(0, 500).forEach((x) => localStorage.removeItem(x));
      }
    },
  };
}

const state = {
  moves: [], headers: {}, data: null, cur: 0, orientation: "white",
  pool: null, cache: persistentCache(), run: 0, preferColor: null,
};

const ground = Chessground($("board"), {
  coordinates: true, animation: { duration: 180 },
  drawable: {
    enabled: false, visible: true,
    // One arrow colour per move label.
    brushes: Object.fromEntries(Object.entries(CLASSES).map(([k, c]) =>
      [k, { key: k, color: c.color, opacity: 0.9, lineWidth: 11 }])),
  },
  premovable: { enabled: false },
  // Pieces can be dragged from square to square, or clicked then clicked again.
  draggable: { enabled: true, showGhost: true, distance: 3 },
  selectable: { enabled: true },
  movable: { free: false, color: undefined, showDests: true, events: { after: (o, d) => onBoardMove(o, d) } },
});

// Redrawing the board while a piece is held would drop it: wait for the drop.
function whenBoardIdle(fn) {
  if (ground.state.draggable.current) window.addEventListener("pointerup", () => setTimeout(fn, 0), { once: true });
  else fn();
}

// Legal destinations for chessground, from a FEN.
function legalDests(fen) {
  const dests = new Map();
  for (const m of new Chess(fen).moves({ verbose: true })) {
    if (!dests.has(m.from)) dests.set(m.from, []);
    dests.get(m.from).push(m.to);
  }
  return dests;
}
function boardState(fen) {
  const g = new Chess(fen);
  const color = g.turn() === "w" ? "white" : "black";
  return {
    fen, turnColor: color,
    check: g.inCheck() ? color : false,
    movable: { color: g.isGameOver() ? undefined : color, dests: legalDests(fen) },
  };
}

// ---------- home page: username → list of games ----------
let site = localStorage.getItem("site") || "chesscom";
function setSite(s) {
  site = s;
  localStorage.setItem("site", s);
  document.querySelectorAll(".site").forEach((b) => b.classList.toggle("active", b.dataset.site === s));
}
document.querySelectorAll(".site").forEach((b) => b.onclick = () => { setSite(b.dataset.site); $("gamesList").innerHTML = ""; $("userInput").focus(); });
setSite(site);

function showError(msg) { $("error").textContent = msg; $("error").classList.toggle("hidden", !msg); }
const knightHtml = (text) => `<div class="list-loader"><div class="knight-loader small"><span class="knight"></span><span class="shadow"></span></div><span>${text}</span></div>`;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const SPEED = { bullet: "Bullet", blitz: "Blitz", rapid: "Rapid", daily: "Daily", classical: "Classical", correspondence: "Daily", ultraBullet: "Bullet" };
function gameRow(g) {
  const me = g.myColor, opp = me === "white" ? "black" : "white";
  const b = document.createElement("button");
  b.className = "game-row";
  const res = { win: ["W", "Win"], loss: ["L", "Loss"], draw: ["D", "Draw"] }[g.result];
  const player = (c) => `<span class="g-player${c === me ? " me" : ""}"><span class="sw ${c}"></span><span class="g-name">${esc(g[c])}</span> <span class="g-elo">${g[c + "Elo"] ?? ""}</span></span>`;
  b.innerHTML = `<span class="c-res res-${g.result}">${res[1]}</span>
    <span class="c-players">${player(me)}<span class="vs">vs</span>${player(opp)}</span>
    <span class="c-type">${SPEED[g.speed] || g.speed}</span>
    <span class="c-date">${new Date(g.date).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</span>`;
  b.onclick = () => openGame(g.pgn, me);
  $("gamesList").querySelector(".list-loader")?.remove();
  $("gamesList").appendChild(b);
}

// Chess.com stores games in monthly archives; walk them newest → oldest.
const cc = { user: "", archives: [], next: 0, buffer: [] };
async function fetchChessCom(user) {
  const arch = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/games/archives`);
  if (!arch.ok) throw new Error(`No Chess.com player called “${user}”.`);
  const { archives } = await arch.json();
  Object.assign(cc, { user: user.toLowerCase(), archives: [...archives].reverse(), next: 0, buffer: [] });
  await moreChessCom();
}
async function moreChessCom(count = 25) {
  while (cc.buffer.length < count && cc.next < cc.archives.length) {
    const j = await (await fetch(cc.archives[cc.next++])).json();
    cc.buffer.push(...(j.games || []).filter((g) => g.rules === "chess" && g.pgn).reverse());
  }
  for (const g of cc.buffer.splice(0, count)) {
    const myColor = g.white.username.toLowerCase() === cc.user ? "white" : "black";
    const mine = g[myColor].result;
    gameRow({
      pgn: g.pgn, white: g.white.username, black: g.black.username,
      whiteElo: g.white.rating, blackElo: g.black.rating, speed: g.time_class, date: g.end_time * 1000, myColor,
      result: mine === "win" ? "win" : ["agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"].includes(mine) ? "draw" : "loss",
    });
  }
  return cc.buffer.length > 0 || cc.next < cc.archives.length;
}

const li = { user: "", until: null };
async function fetchLichess(user) {
  Object.assign(li, { user, until: null });
  return moreLichess();
}
async function moreLichess(count = 25) {
  const r = await fetch(`https://lichess.org/api/games/user/${encodeURIComponent(li.user)}?max=${count}&pgnInJson=true&clocks=false&evals=false${li.until ? "&until=" + li.until : ""}`,
    { headers: { Accept: "application/x-ndjson" } });
  if (!r.ok) throw new Error(`No Lichess player called “${li.user}”.`);
  const games = (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const g of games) {
    li.until = g.createdAt - 1;
    if (g.variant !== "standard" || !g.pgn) continue;
    const wName = g.players.white.user?.name || "Anonymous", bName = g.players.black.user?.name || "Anonymous";
    const myColor = wName.toLowerCase() === li.user.toLowerCase() ? "white" : "black";
    gameRow({
      pgn: g.pgn, white: wName, black: bName, whiteElo: g.players.white.rating, blackElo: g.players.black.rating,
      speed: g.speed, date: g.createdAt, myColor, result: !g.winner ? "draw" : g.winner === myColor ? "win" : "loss",
    });
  }
  return games.length === count;
}

function addMoreButton(hasMore) {
  $("gamesList").querySelector(".more-btn")?.remove();
  if (!hasMore) return;
  const more = document.createElement("button");
  more.className = "more-btn";
  more.textContent = "Load older games";
  more.className = "more-btn btn";
  more.onclick = async () => {
    more.textContent = "Loading…"; more.disabled = true;
    try { addMoreButton(site === "chesscom" ? await moreChessCom() : await moreLichess()); }
    catch { more.textContent = "Couldn't load — try again"; more.disabled = false; }
  };
  $("gamesList").appendChild(more);
}

let searchRun = 0;
async function searchGames(user) {
  user = user.trim();
  if (!user) return;
  const run = ++searchRun;
  localStorage.setItem("user", user);
  showError("");
  const list = $("gamesList");
  list.innerHTML = `<div class="list-head"><span>Result</span><span>Players</span><span>Type</span><span>Date</span></div>` + knightHtml("Loading your games…");
  try {
    const hasMore = site === "chesscom" ? await fetchChessCom(user) : await fetchLichess(user);
    if (run !== searchRun) return;
    list.querySelector(".list-loader")?.remove();
    if (!list.querySelector(".game-row")) list.innerHTML = `<p class="empty">No games found for ${esc(user)} yet. Check the spelling, or switch between Chess.com and Lichess.</p>`;
    addMoreButton(hasMore);
  } catch (e) {
    if (run === searchRun) list.innerHTML = `<p class="error center">${esc(e.message)}</p>`;
  }
}
$("searchForm").onsubmit = (e) => { e.preventDefault(); $("userInput").blur(); searchGames($("userInput").value); };

$("pgnToggle").onclick = () => $("pgnBox").classList.toggle("hidden");
$("sampleBtn").onclick = () => { $("pgnInput").value = SAMPLE_PGN; };
$("pgnGo").onclick = () => {
  const pgn = $("pgnInput").value.trim();
  if (!pgn) return showError("Paste a PGN first.");
  try { new Chess().loadPgn(pgn); } catch (e) { return showError("Couldn't read that PGN: " + e.message); }
  openGame(pgn, null);
};

// ---------- pages: #/ = home, #/game = analysis ----------
function openGame(pgn, myColor) {
  sessionStorage.setItem("game", JSON.stringify({ pgn, myColor, id: Date.now() }));
  location.hash = "#/game";
}
let shownGameId = null;
function route() {
  const game = location.hash.startsWith("#/game") ? JSON.parse(sessionStorage.getItem("game") || "null") : null;
  $("homeView").classList.toggle("hidden", !!game);
  $("gameView").classList.toggle("hidden", !game);
  document.body.classList.toggle("on-game", !!game);
  if (!game) {
    // The analysis keeps running, so coming back (browser Back) finds it finished.
    if (state.explore) leaveExplore(false);
    if (location.hash.startsWith("#/game")) history.replaceState(null, "", "#/");
    return;
  }
  window.scrollTo(0, 0);
  ground.redrawAll();
  if (game.id !== shownGameId) { shownGameId = game.id; analyse(game.pgn, game.myColor); }
}
window.addEventListener("hashchange", route);

// Use the knight piece image from the board's piece set for the loader.
{
  const probe = document.createElement("div");
  probe.className = "cg-wrap";
  probe.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
  probe.innerHTML = `<piece class="knight white"></piece>`;
  document.body.appendChild(probe);
  document.documentElement.style.setProperty("--knight-img", getComputedStyle(probe.firstChild).backgroundImage);
  probe.remove();
}

// ---------- analysis ----------
// Progress: the knight loader on the board until the first review is ready,
// then a small status line while the deep analysis refines it.
let progressMode = "loader";
function setProgress(done, total) {
  const pct = Math.round((100 * done) / total);
  if (progressMode === "loader") $("loaderText").textContent = `Analysing your game… ${pct}%`;
  else $("deepStatus").textContent = `Improving accuracy… ${pct}%`;
}
function showLoader(text) { $("loaderText").textContent = text; $("boardLoader").classList.remove("hidden"); }
function hideLoader() { $("boardLoader").classList.add("hidden"); }

function getPool() {
  // Share one loading promise so a click during preload doesn't start a second engine.
  if (!state.poolPromise) state.poolPromise = loadPool().catch((e) => { state.poolPromise = null; throw e; });
  return state.poolPromise;
}
async function loadPool() {
  const pool = new EnginePool();
  await pool.start((loaded, total) => {
    state.engineLoad = loaded < total ? `Loading the engine… ${Math.round((100 * loaded) / total)}%` : "Starting the engine…";
    if (progressMode === "loader" && !$("boardLoader").classList.contains("hidden")) $("loaderText").textContent = state.engineLoad;
  });
  state.pool = pool;
  return pool;
}

// One analysis pass over the whole game. Returns per-position results, or
// null if a newer analysis started meanwhile.
async function runPass(pool, moves, fens, depth, altDepth, label, maxMs) {
  const key = (f) => `full|${depth}|${f}`;
  const altKey = (f) => `full|alt${altDepth}|${f}`;
  const todo = [...new Set(fens.filter((f) => !isTerminal(f) && !state.cache.has(key(f))))];
  if (todo.length) {
    setProgress(0, todo.length);
    const res = await pool.analyseAll(todo, depth, (d, t) => setProgress(d, t), maxMs);
    if (!res) return null;
    todo.forEach((f, i) => state.cache.set(key(f), res[i]));
  }
  const results = fens.map((f) => state.cache.get(key(f)));

  // Where the played move was the engine's best, check how good the runner-up
  // was (needed to spot "Great" only-moves). A shallower search is enough.
  const alt = [];
  moves.forEach((m, i) => {
    const best = results[i]?.lines?.[0]?.move;
    if (best !== m.from + m.to + (m.promotion || "") || m.san.includes("#")) return;
    const others = new Chess(m.before).moves({ verbose: true })
      .map((x) => x.from + x.to + (x.promotion || "")).filter((u) => u !== best);
    if (!others.length || state.cache.has(altKey(m.before))) return;
    alt.push({ fen: m.before, searchmoves: others });
  });
  if (alt.length) {
    const altRes = await pool.analyseAll(alt, altDepth, (d, t) => setProgress(d, t), maxMs / 2);
    if (!altRes) return null;
    alt.forEach((j, i) => state.cache.set(altKey(j.fen), altRes[i]?.lines?.[0] || null));
  }
  return results.map((r, i) => {
    const second = state.cache.has(altKey(moves[i]?.before)) ? state.cache.get(altKey(moves[i].before)) : null;
    return r && second ? { ...r, lines: [r.lines[0], second] } : r;
  });
}

async function analyse(pgn, myColor) {
  const game = new Chess();
  try { game.loadPgn(pgn); } catch (e) { location.hash = "#/"; return showError("Couldn't read that game: " + e.message); }
  const moves = game.history({ verbose: true });
  if (!moves.length) { location.hash = "#/"; return showError("That game has no moves."); }

  const run = ++state.run; // a newer game cancels this one
  document.activeElement?.blur(); // so ← → work straight away
  if (state.explore) leaveExplore(false);
  state.data = null;
  state.preferColor = myColor;
  // Show the game's starting position under the loader straight away.
  state.orientation = myColor || "white";
  ground.set({ fen: moves[0].before, orientation: state.orientation, lastMove: undefined, movable: { color: undefined } });
  ground.setAutoShapes([]);
  $("badge").classList.add("hidden");
  ["comment", "alts", "summary", "moves", "perf", "deepStatus", "topPlayer", "bottomPlayer"].forEach((id) => $(id).innerHTML = "");
  document.body.classList.add("loading-game");
  progressMode = "loader";
  showLoader(state.pool ? "Analysing your game…" : state.engineLoad || "Loading the engine…");
  try {
    const pool = await getPool();
    if (run !== state.run) return;
    pool.abort();
    const fens = [moves[0].before, ...moves.map((m) => m.after)];
    let first = true;
    const show = (results) => {
      state.data = buildReview(moves, results);
      if (first) {
        state.moves = moves;
        state.headers = game.getHeaders();
        state.orientation = state.preferColor || "white";
        renderReview();
        state.lastShownPly = null;
        goTo(0);
        first = false;
      } else {
        renderReview();
        // Stay on the move you're looking at; don't kick you out of explore mode.
        if (!state.explore) whenBoardIdle(() => { if (!state.explore) goTo(state.cur); });
      }
    };

    // Pass 1: a quick look so the review is usable within seconds.
    const quick = await runPass(pool, moves, fens, QUICK_DEPTH, QUICK_ALT_DEPTH, "", QUICK_MAX_MS);
    if (!quick || run !== state.run) return;
    hideLoader();
    document.body.classList.remove("loading-game");
    show(quick);

    // Pass 2: the full-depth review; upgrades the page in place when done.
    progressMode = "status";
    const deep = await runPass(pool, moves, fens, DEPTH, ALT_DEPTH, "", DEEP_MAX_MS);
    if (!deep || run !== state.run) return;
    show(deep);
    $("deepStatus").textContent = "";
  } catch (e) {
    console.error(e);
    if (run === state.run) $("loaderText").textContent = "Something went wrong: " + e.message;
  }
}

// ---------- rendering ----------
const icon = (cls, extra = "") =>
  `<span class="icon ${extra}" style="background:${CLASSES[cls].color}" title="${CLASSES[cls].label}">${CLASSES[cls].symbol}</span>`;

function renderPlayers() {
  const h = state.headers, s = state.data.summary;
  const card = (c) => `<span class="dot ${c === "w" ? "white" : "black"}"></span>
    <span class="pname">${esc(h[c === "w" ? "White" : "Black"] || (c === "w" ? "White" : "Black"))}</span>
    <span class="elo">${h[c === "w" ? "WhiteElo" : "BlackElo"] || ""}</span>
    <span class="acc" title="Accuracy">${s[c].accuracy.toFixed(1)}<small>%</small></span>`;
  const bottom = state.orientation === "white" ? "w" : "b";
  $("bottomPlayer").innerHTML = card(bottom);
  $("topPlayer").innerHTML = card(bottom === "w" ? "b" : "w");
}

function renderReview() {
  const { summary, review } = state.data;
  const h = state.headers;
  const gr = gameRatings(summary, +h.WhiteElo || null, +h.BlackElo || null);

  let html = `<div class="names"><span></span><span>${h.White || "White"}</span><span>${h.Black || "Black"}</span></div>
    <div class="acc-row"><b>Accuracy</b><div class="acc-box w">${summary.w.accuracy.toFixed(1)}</div><div class="acc-box b">${summary.b.accuracy.toFixed(1)}</div></div>
    <div class="stat-row" title="The strength you played at in this game, estimated from accuracy and both ratings"><span>Game rating</span><span class="gr">${gr.w ?? "–"}</span><span class="gr">${gr.b ?? "–"}</span></div>
    <div class="stat-row" title="Average centipawn loss per move (lower is better)"><span>Avg. centipawn loss</span><span>${Math.round(summary.w.acpl)}</span><span>${Math.round(summary.b.acpl)}</span></div>
    <table>`;
  for (const k of SUMMARY_ORDER) {
    html += `<tr data-cls="${k}" style="cursor:pointer"><td class="lbl">${icon(k)} <span style="color:${CLASSES[k].color}">${CLASSES[k].label}</span></td>
      <td class="n" style="color:${CLASSES[k].color}">${summary.w[k]}</td><td class="n" style="color:${CLASSES[k].color}">${summary.b[k]}</td></tr>`;
  }
  $("summary").innerHTML = html + "</table>";
  $("summary").querySelectorAll("tr[data-cls]").forEach((tr) => tr.onclick = () => {
    const hits = review.filter((r) => r.cls === tr.dataset.cls);
    if (!hits.length) return;
    const next = hits.find((r) => r.ply > state.cur) || hits[0];
    goTo(next.ply);
  });

  // move list
  const rows = [];
  review.forEach((r) => {
    const no = +r.move.before.split(" ")[5];
    let row = rows[rows.length - 1];
    if (r.move.color === "w" || !row || row.no !== no) {
      row = { no, w: null, b: null };
      rows.push(row);
    }
    row[r.move.color] = r;
  });
  const cell = (r) => r
    ? `<div class="mv" data-ply="${r.ply}">${icon(r.cls)}<span>${r.move.san}</span></div>`
    : `<div class="mv"></div>`;
  $("moves").innerHTML = rows.map((row) => `<div class="mrow"><div class="no">${row.no}.</div>${cell(row.w)}${cell(row.b)}</div>`).join("");
  $("moves").querySelectorAll(".mv[data-ply]").forEach((el) => el.onclick = () => goTo(+el.dataset.ply));
  renderPerformance();

  renderPlayers();
}

// End of the review: how strong each side played, next to their real rating.
function renderPerformance() {
  const { summary } = state.data;
  const h = state.headers;
  const gr = gameRatings(summary, +h.WhiteElo || null, +h.BlackElo || null);
  const result = h.Result && h.Result !== "*" ? h.Result.replace("1/2", "½") : "";
  const row = (c) => {
    const side = c === "w" ? "White" : "Black";
    const rating = gr[c], real = +h[side + "Elo"] || null;
    let diff = "";
    if (rating && real) {
      const d = rating - real;
      diff = `<span class="perf-diff ${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : "−"}${Math.abs(d)}</span>`;
    }
    return `<div class="perf-row">
      <span class="dot ${c === "w" ? "white" : "black"}"></span>
      <span class="perf-name">${esc(h[side] || side)}</span>
      <span class="perf-real">${real ? "rated " + real : ""}</span>
      <span class="perf-rating">${rating ?? "–"}</span>${diff || '<span class="perf-diff"></span>'}
    </div>`;
  };
  const short = !gr.w || !gr.b;
  $("perf").innerHTML = `<div class="perf-head"><span>Game rating</span><span class="muted">${result}</span></div>
    ${row("w")}${row("b")}
    <p class="perf-note">${short ? `Needs at least ${MIN_RATED_MOVES} moves per side. ` : ""}The strength each side played at in this game, estimated from accuracy and both players' ratings. One game is a small sample.</p>`;
}

function squarePos(sq) {
  let f = sq.charCodeAt(0) - 97, r = +sq[1] - 1;
  if (state.orientation === "black") { f = 7 - f; r = 7 - r; }
  return { left: ((f + 1) / 8) * 100, top: ((7 - r) / 8) * 100 };
}

function renderEvalBar(e) {
  const wp = e.wpWhite;
  const bar = $("evalbar");
  bar.classList.toggle("flipped", state.orientation === "black");
  $("evalfill").style.height = `${wp * 100}%`;
  const t = $("evaltext");
  let txt = formatEval(e).replace("+", "");
  if (e.mateWhite === null) txt = Math.abs(e.cpWhite / 100).toFixed(1);
  else if (!e.terminal) txt = "M" + Math.abs(e.mateWhite);
  t.textContent = txt;
  const whiteAhead = wp >= 0.5;
  const atBottom = (state.orientation === "white") === whiteAhead;
  t.style.top = atBottom ? "auto" : "6px";
  t.style.bottom = atBottom ? "6px" : "auto";
  t.style.color = whiteAhead ? "#333" : "#eee";
}

function renderComment() {
  const box = $("comment");
  const { evals, review } = state.data;
  if (state.cur === 0) {
    box.innerHTML = `<div class="txt"><b>Starting position.</b><div class="line">${matchMedia("(pointer: coarse)").matches ? "Tap ◀ ▶ to step through the game, or tap a move in the list." : "← → step through the game, ↑ ↓ jump to the start or end."}</div></div>
      <span class="evalchip">${formatEval(evals[0])}</span>`;
    return;
  }
  const r = review[state.cur - 1];
  const showBest = r.bestUci && r.bestUci !== r.playedUci && !["best", "brilliant", "great", "forced"].includes(r.cls);
  const line = showBest ? `<div class="line">Best: ${r.bestLineSan.join(" ")}</div>`
    : `<div class="line">${pvToSan(r.move.after, evals[state.cur].lines[0]?.pv || [], 6).join(" ")}</div>`;
  box.innerHTML = `${icon(r.cls)}<div class="txt"><b style="color:${CLASSES[r.cls].color}">${CLASSES[r.cls].label}</b><br>${describe(r)}${line}</div>
    <span class="evalchip">${formatEval(evals[state.cur])}</span>`;
}

function drawGraph() {
  const cv = $("graph");
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext("2d");
  ctx.scale(dpr, dpr);
  const { evals, review } = state.data;
  const n = evals.length - 1;
  const x = (i) => (n ? (i / n) * W : 0);
  const y = (wp) => (1 - Math.min(0.97, Math.max(0.03, wp))) * H;

  ctx.fillStyle = "#403d39"; ctx.fillRect(0, 0, W, H);
  ctx.beginPath(); ctx.moveTo(0, H);
  evals.forEach((e, i) => ctx.lineTo(x(i), y(e.wpWhite)));
  ctx.lineTo(W, H); ctx.closePath();
  ctx.fillStyle = "#f2f0ec"; ctx.fill();
  ctx.strokeStyle = "rgba(128,128,128,.6)"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2); ctx.stroke();

  ctx.strokeStyle = "#81b64c"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x(state.cur), 0); ctx.lineTo(x(state.cur), H); ctx.stroke();

  review.forEach((r) => {
    if (!["brilliant", "great", "mistake", "miss", "blunder"].includes(r.cls)) return;
    ctx.beginPath();
    ctx.arc(x(r.ply), y(evals[r.ply].wpWhite), 4, 0, Math.PI * 2);
    ctx.fillStyle = CLASSES[r.cls].color; ctx.fill();
    ctx.strokeStyle = "#222"; ctx.lineWidth = 1; ctx.stroke();
  });
}
$("graph").onclick = (ev) => {
  if (!state.data) return;
  const rect = ev.currentTarget.getBoundingClientRect();
  const n = state.data.evals.length - 1;
  goTo(Math.round(((ev.clientX - rect.left) / rect.width) * n));
};
window.addEventListener("resize", () => { ground.redrawAll(); if (state.data) { drawGraph(); goTo(state.cur); } });

// Brilliant moves: dim the whole board for 2 s with an aqua glow on the square.
function playSpotlight(sq) {
  const el = $("spotlight");
  let f = sq.charCodeAt(0) - 97, r = +sq[1] - 1;
  if (state.orientation === "black") { f = 7 - f; r = 7 - r; }
  el.style.setProperty("--x", `${((f + 0.5) / 8) * 100}%`);
  el.style.setProperty("--y", `${((7 - r + 0.5) / 8) * 100}%`);
  el.style.setProperty("--sx", `${(f / 8) * 100}%`);
  el.style.setProperty("--sy", `${((7 - r) / 8) * 100}%`);
  el.classList.remove("on");
  void el.offsetWidth; // restart the animation
  el.classList.add("on");
  playRipple();
}

// Sound on/off button (remembered between visits).
function renderSoundBtn() {
  const on = soundEnabled();
  $("soundBtn").innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/>${on ? '<path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>' : '<path d="m16 9 6 6M22 9l-6 6"/>'}</svg>`;
  $("soundBtn").setAttribute("aria-pressed", String(on));
  $("soundBtn").classList.toggle("off", !soundEnabled());
}
$("soundBtn").onclick = () => { setSoundEnabled(!soundEnabled()); renderSoundBtn(); };
renderSoundBtn();

function goTo(ply) {
  if (!state.data) return;
  if (state.explore) leaveExplore(false);
  const n = state.moves.length;
  state.cur = Math.max(0, Math.min(n, ply));
  const e = state.data.evals[state.cur];
  const r = state.cur ? state.data.review[state.cur - 1] : null;
  const shapes = [];
  if (r && r.bestUci && r.bestUci !== r.playedUci && !["best", "brilliant", "great", "forced"].includes(r.cls)) {
    shapes.push({ orig: r.bestUci.slice(0, 2), dest: r.bestUci.slice(2, 4), brush: "green" });
  }
  ground.set({
    ...boardState(e.fen), orientation: state.orientation,
    lastMove: r ? [r.move.from, r.move.to] : undefined,
  });
  ground.setAutoShapes(shapes);

  const badge = $("badge");
  if (r) {
    const p = squarePos(r.move.to);
    badge.style.left = p.left + "%";
    badge.style.top = p.top + "%";
    badge.style.background = CLASSES[r.cls].color;
    badge.textContent = CLASSES[r.cls].symbol;
    badge.classList.remove("hidden");
    badge.style.animation = "none"; void badge.offsetWidth; badge.style.animation = "";
  } else badge.classList.add("hidden");

  // Spotlight only when you arrive on a Brilliant move (not when the deep
  // analysis re-renders the move you're already looking at).
  const arrived = state.cur !== state.lastShownPly;
  if (arrived) $("spotlight").classList.remove("on");
  if (arrived && r?.cls === "brilliant") playSpotlight(r.move.to);
  else if (arrived && state.lastShownPly !== null && Math.abs(state.cur - state.lastShownPly) === 1) {
    // Stepping one move forward or back: the piece sound of the move made/undone.
    const m = state.moves[Math.max(state.cur, state.lastShownPly) - 1];
    if (m) playMove(moveSoundKind(m));
  }
  state.lastShownPly = state.cur;

  document.querySelectorAll(".mv.current").forEach((x) => x.classList.remove("current"));
  const cur = document.querySelector(`.mv[data-ply="${state.cur}"]`);
  if (cur) {
    cur.classList.add("current");
    const list = $("moves");
    const top = cur.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 30) list.scrollTop = top - list.clientHeight / 2;
  }
  renderEvalBar(e);
  renderComment();
  drawGraph();
  renderAlts();
}

$("prevBtn").onclick = () => (state.explore ? exploreStep(-1) : goTo(state.cur - 1));
$("nextBtn").onclick = () => (state.explore ? exploreStep(1) : goTo(state.cur + 1));
function flipBoard() {
  state.orientation = state.orientation === "white" ? "black" : "white";
  if (state.explore) { renderPlayers(); ground.set({ orientation: state.orientation }); renderExplore(); }
  else if (state.data) { renderPlayers(); goTo(state.cur); } else ground.set({ orientation: state.orientation });
};
document.addEventListener("keydown", (e) => {
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
  if (!document.body.classList.contains("on-game") || !state.data) return;
  if (state.explore && e.key === "ArrowLeft") exploreStep(-1);
  else if (state.explore && e.key === "ArrowRight") exploreStep(1);
  else if (state.explore && e.key === "Escape") leaveExplore(true);
  else if (e.key === "ArrowLeft") goTo(state.cur - 1);
  else if (e.key === "ArrowRight") goTo(state.cur + 1);
  else if (e.key === "Home" || e.key === "ArrowUp") goTo(0);
  else if (e.key === "End" || e.key === "ArrowDown") goTo(Infinity);
  else if (e.key.toLowerCase() === "f") flipBoard();
  else return;
  e.preventDefault();
});

// Start loading the big engine right away so it is ready by the time a game is picked.
getPool().catch((e) => showError("The engine failed to load: " + e.message));

// ---------- explore mode: try your own moves on the board ----------
// state.explore = { basePly, line: [{ move, r, evalAfter }], idx }
const EXPLORE_DEPTH = 18;
const EXPLORE_MAX_MS = 2500;
let exploreEngine = null;

function currentFen() {
  if (state.explore && state.explore.idx >= 0) return state.explore.line[state.explore.idx].move.after;
  return state.data.evals[state.explore ? state.explore.basePly : state.cur].fen;
}

function onBoardMove(orig, dest) {
  if (!state.data) return;
  const g = new Chess(currentFen());
  let move;
  try { move = g.move({ from: orig, to: dest, promotion: "q" }); } catch { return renderCurrent(); }
  const uci = move.from + move.to + (move.promotion || "");
  const same = (m) => m && m.from + m.to + (m.promotion || "") === uci;

  if (!state.explore) {
    // Playing the game's own next move just steps forward in the game.
    if (same(state.moves[state.cur])) return goTo(state.cur + 1);
    state.explore = { basePly: state.cur, line: [], idx: -1 };
    document.body.classList.add("exploring");
  }
  const ex = state.explore;
  // Same as the next move already in your line: just step into it.
  if (same(ex.line[ex.idx + 1]?.move)) { ex.idx++; return renderExplore(); }
  ex.line = ex.line.slice(0, ex.idx + 1);
  const node = { move, r: null, evalAfter: null };
  ex.line.push(node);
  ex.idx = ex.line.length - 1;
  playMove(moveSoundKind(move));
  renderExplore();
  evaluateNode(node);
}

async function evalFen(fen) {
  if (isTerminal(fen)) return null;
  const deep = state.cache.get(`full|${DEPTH}|${fen}`);
  if (deep) return deep;
  const key = `full|explore|${fen}`;
  if (state.cache.has(key)) return state.cache.get(key);
  if (!exploreEngine) exploreEngine = createEngine();
  const eng = await exploreEngine;
  const res = await eng.analyse(fen, EXPLORE_DEPTH, null, EXPLORE_MAX_MS);
  if (res.lines[0]) state.cache.set(key, res);
  return res;
}

async function evaluateNode(node) {
  try {
    const [before, after] = await Promise.all([evalFen(node.move.before), evalFen(node.move.after)]);
    const data = buildReview([node.move], [before, after]);
    node.r = data.review[0];
    node.evalAfter = data.evals[1];
    const ex = state.explore;
    if (ex && ex.line[ex.idx] === node) {
      whenBoardIdle(() => { if (state.explore && state.explore.line[state.explore.idx] === node) renderExplore(); });
      if (node.r.cls === "brilliant") playSpotlight(node.move.to);
    }
  } catch (e) { console.error(e); }
}

function exploreStep(dir) {
  const ex = state.explore;
  const idx = ex.idx + dir;
  if (idx < -1 || idx >= ex.line.length) return;
  const m = ex.line[Math.max(idx, ex.idx)]?.move;
  if (m) playMove(moveSoundKind(m));
  // Stepping back past your first move returns to the real game at the
  // position you branched from, so → then continues with the game's moves.
  if (idx < 0) return leaveExplore(true);
  ex.idx = idx;
  renderExplore();
}

// back = true: return to the game where you branched off.
function leaveExplore(back) {
  const base = state.explore.basePly;
  state.explore = null;
  document.body.classList.remove("exploring");
  $("spotlight").classList.remove("on");
  if (back) goTo(base);
}

function renderCurrent() { state.explore ? renderExplore() : goTo(state.cur); }

function renderExplore() {
  const ex = state.explore;
  const node = ex.idx >= 0 ? ex.line[ex.idx] : null;
  const fen = currentFen();
  const r = node?.r;
  ground.set({ ...boardState(fen), orientation: state.orientation, lastMove: node ? [node.move.from, node.move.to] : undefined });
  const shapes = [];
  if (r && r.bestUci && r.bestUci !== r.playedUci && !["best", "brilliant", "great", "forced"].includes(r.cls)) {
    shapes.push({ orig: r.bestUci.slice(0, 2), dest: r.bestUci.slice(2, 4), brush: "green" });
  }
  ground.setAutoShapes(shapes);

  const badge = $("badge");
  if (r) {
    const p = squarePos(node.move.to);
    Object.assign(badge.style, { left: p.left + "%", top: p.top + "%", background: CLASSES[r.cls].color });
    badge.textContent = CLASSES[r.cls].symbol;
    badge.classList.remove("hidden");
  } else badge.classList.add("hidden");
  if (!node || !r || r.cls !== "brilliant") $("spotlight").classList.remove("on");

  const evalNow = node ? node.evalAfter : state.data.evals[ex.basePly];
  if (evalNow) renderEvalBar(evalNow);

  // Your line so far, numbered like a game score.
  const parts = ex.line.map((n, i) => {
    const [, side, , , , full] = n.move.before.split(" ");
    const num = side === "w" ? `${full}. ` : i === 0 ? `${full}… ` : "";
    return `<span class="xmv${i === ex.idx ? " current" : ""}" data-i="${i}">${num}${n.move.san}</span>`;
  }).join(" ");
  let verdict;
  if (!node) verdict = `<div class="txt">Branch point — drag a piece to try a move.</div>`;
  else if (!r) verdict = `<div class="txt"><b>${node.move.san}</b><br><span class="muted">Stockfish is thinking…</span></div>`;
  else {
    const showBest = r.bestUci && r.bestUci !== r.playedUci && !["best", "brilliant", "great", "forced"].includes(r.cls);
    const line = showBest ? `<div class="line">Best: ${r.bestLineSan.join(" ")}</div>`
      : `<div class="line">${pvToSan(node.move.after, node.evalAfter?.lines?.[0]?.pv || [], 6).join(" ")}</div>`;
    verdict = `${icon(r.cls)}<div class="txt"><b style="color:${CLASSES[r.cls].color}">${CLASSES[r.cls].label}</b><br>${describe(r)}${line}</div>
      <span class="evalchip">${formatEval(node.evalAfter)}</span>`;
  }
  $("comment").innerHTML = `<div class="explore-head"><span>Your line</span>
      <button class="back-game" id="backGame">Back to game</button></div>
    <div class="explore-body">${verdict}</div>
    <div class="explore-line">${parts}</div>`;
  $("backGame").onclick = () => leaveExplore(true);
  renderAlts();
  $("comment").querySelectorAll(".xmv").forEach((el) => el.onclick = () => { ex.idx = +el.dataset.i; renderExplore(); });
}

// ---------- better moves: the engine's top 3 for the position before the move ----------
const ALT_LINES = 3;
const ALT_MAX_MS = 7000;
let altEngine = null;
let altBusy = false, altWanted = null, altRunning = null, altCut = false;
const altMem = new Map(); // this visit's results, including shallower ones
let altHover = -1;

// The move being looked at: the position before it, and what was played.
function altContext() {
  if (!state.data) return null;
  if (state.explore) {
    const node = state.explore.idx >= 0 ? state.explore.line[state.explore.idx] : null;
    if (!node) return null;
    const m = node.move;
    return { fen: m.before, played: m.from + m.to + (m.promotion || ""), san: m.san, r: node.r };
  }
  if (state.cur === 0) return null;
  const r = state.data.review[state.cur - 1];
  return { fen: state.data.evals[state.cur - 1].fen, played: r.playedUci, san: r.move.san, r };
}

const altKey = (fen) => `full|mpv${ALT_LINES}|${DEPTH}|${fen}`;

function requestAlts(fen) {
  if (altWanted === fen || altRunning === fen) return;
  altWanted = fen;
  // A newer position was asked for: cut the running search short (its result is not cached).
  if (altRunning && altEngine) { altCut = true; altEngine.then((e) => e.send("stop")); }
  if (!altBusy) pumpAlts();
}

async function pumpAlts() {
  altBusy = true;
  try {
    while (altWanted) {
      const fen = altWanted;
      altWanted = null;
      if (altMem.has(fen) || state.cache.has(altKey(fen)) || isTerminal(fen)) continue;
      if (!altEngine) altEngine = createEngine();
      const eng = await altEngine;
      altRunning = fen; altCut = false;
      const res = await eng.analyse(fen, DEPTH, null, ALT_MAX_MS, ALT_LINES);
      altRunning = null;
      // Cut short by a newer request: throw it away (it is asked for again if you come back).
      if (altCut || !res.lines[0]) continue;
      altMem.set(fen, res);
      // Save between visits only if it reached (nearly) full depth.
      if ((res.lines[0].depth || 0) >= DEPTH - 2) state.cache.set(altKey(fen), res);
      if (altContext()?.fen === fen) renderAlts();
    }
  } catch (e) { console.error(e); }
  altBusy = false;
  altRunning = null;
}

function renderAlts() {
  const box = $("alts");
  const ctx = altContext();
  if (!ctx) { box.innerHTML = ""; return; }
  if (isTerminal(ctx.fen)) { box.innerHTML = ""; return; }
  const res = state.cache.get(altKey(ctx.fen)) || altMem.get(ctx.fen);
  if (!res) {
    box.innerHTML = `<div class="alts-head">Better moves</div><div class="alts-wait">Checking the top ${ALT_LINES} moves…</div>`;
    requestAlts(ctx.fen);
    return;
  }
  const all = rankAlternatives(ctx.fen, res.lines);
  const playedIdx = all.findIndex((a) => a.uci === ctx.played);
  const playedTop = ["best", "brilliant", "great", "forced"].includes(ctx.r?.cls) || playedIdx === 0;
  // Better than what was played: ranked above it, or (if it is not in the top 3)
  // losing less win chance than it did.
  const better = playedTop ? [] : all.filter((a, i) =>
    a.uci !== ctx.played && (playedIdx >= 0 ? i < playedIdx : a.loss + 0.005 < (ctx.r?.loss ?? 1)));
  const shown = better.length ? better : all.filter((a) => a.uci !== ctx.played);

  const rows = shown.map((a, i) => {
    const c = CLASSES[a.cls];
    return `<div class="alt" data-i="${i}">
      <span class="alt-ic" style="background:${c.color}">${c.symbol}</span>
      <span class="alt-san">${a.san}</span>
      <span class="alt-lbl" style="color:${c.color}">${c.label}</span>
      <span class="alt-ev">${a.evalText}</span>
      <div class="alt-line">${a.lineSan.slice(1).join(" ")}</div>
    </div>`;
  }).join("");
  const head = better.length
    ? `Better than <b>${ctx.san}</b>`
    : `<b>${ctx.san}</b> was the engine's top move. Alternatives:`;
  box.innerHTML = `<div class="alts-head">${head}</div>
    <div class="${better.length ? "" : "alts-faded"}">${rows || '<div class="alts-wait">No other legal moves.</div>'}</div>
    <div class="alts-note">Depth ${res.lines[0]?.depth || DEPTH}. Click a move to play it.</div>`;

  // Arrows: only for moves that beat the one played.
  const drawArrows = () => {
    if (!better.length) return;
    // Hovering a move in the list shows just its arrow.
    ground.setAutoShapes(better.map((a, i) => ({
      orig: a.from, dest: a.to, brush: a.cls,
      label: i === 0 ? undefined : { text: String(i + 1), fill: CLASSES[a.cls].color },
    })).filter((_, i) => altHover < 0 || altHover === i));
  };
  drawArrows();
  box.querySelectorAll(".alt").forEach((el) => {
    const a = shown[+el.dataset.i];
    el.onmouseenter = () => { altHover = better.includes(a) ? +el.dataset.i : -1; drawArrows(); };
    el.onmouseleave = () => { altHover = -1; drawArrows(); };
    el.onclick = () => tryAlternative(a);
  });
}

// Play a suggested move on the board (opens explore mode from the position before).
function tryAlternative(a) {
  altHover = -1;
  if (state.explore) state.explore.idx--;
  else goTo(state.cur - 1);
  onBoardMove(a.from, a.to);
}

// ---------- start ----------
{
  const saved = localStorage.getItem("user");
  if (saved) { $("userInput").value = saved; searchGames(saved); }
  route();
}
