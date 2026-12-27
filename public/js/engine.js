// Stockfish 19 (WASM) wrapper: a pool of single-threaded engines running the
// full NNUE network — the strongest Stockfish that runs in a browser without
// special server headers, so it works on any static host.

const ENGINE_JS = "vendor/stockfish/stockfish-19-single.js";
const PARTS_JSON = "vendor/stockfish/stockfish-19-single.parts.json";

// The 99 MB network is published as ~20 MB parts (see scripts/copy-vendor.js).
// Download them (the browser caches them for later visits), join them into one
// in-memory file, and hand its blob: URL to the engine, which reads the network
// location from the part of its own URL after "#".
async function assembleNetwork(onProgress) {
  const manifest = await (await fetch(PARTS_JSON)).json();
  const base = PARTS_JSON.slice(0, PARTS_JSON.lastIndexOf("/") + 1);
  let loaded = 0;
  const chunks = await Promise.all(manifest.parts.map(async (name) => {
    const res = await fetch(base + name);
    if (!res.ok) throw new Error(`Engine download failed (${name}: HTTP ${res.status})`);
    const reader = res.body.getReader();
    const pieces = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, manifest.size);
    }
    return new Blob(pieces);
  }));
  return URL.createObjectURL(new Blob(chunks, { type: "application/wasm" }));
}

// Runs fn(engineUrl), then frees the joined network from memory (each engine
// keeps its own compiled copy once it has started).
async function withEngineUrl(fn, onProgress) {
  const blobUrl = await assembleNetwork(onProgress);
  try { return await fn(`${ENGINE_JS}#${encodeURIComponent(blobUrl)}`); }
  finally { URL.revokeObjectURL(blobUrl); }
}

class EngineWorker {
  constructor(file) {
    this.worker = new Worker(file);
    this.listeners = [];
    this.queue = Promise.resolve(); // one search at a time per engine
    this.worker.onmessage = (e) => {
      const line = typeof e.data === "string" ? e.data : String(e.data);
      for (const l of [...this.listeners]) l(line);
    };
  }
  send(cmd) { this.worker.postMessage(cmd); }
  waitFor(predicate) {
    return new Promise((resolve) => {
      const fn = (line) => {
        if (predicate(line)) {
          this.listeners = this.listeners.filter((x) => x !== fn);
          resolve(line);
        }
      };
      this.listeners.push(fn);
    });
  }
  async init(threads, hash) {
    this.send("uci");
    await this.waitFor((l) => l === "uciok");
    if (threads > 1) this.send(`setoption name Threads value ${threads}`);
    this.send(`setoption name Hash value ${hash}`);
    this.send("setoption name MultiPV value 1");
    this.multipv = 1;
    this.send("isready");
    await this.waitFor((l) => l === "readyok");
  }

  // Returns { lines: [{ move, pv, cp, mate }], bestmove } — scores from side-to-move POV.
  // searchmoves: optional list of UCI moves to restrict the search to.
  // maxMs: time cap — the search stops at the depth OR the time, whichever is first.
  // multipv: how many best lines to return (sorted best first).
  analyse(fen, depth, searchmoves = null, maxMs = 8000, multipv = 1) {
    const job = () => new Promise((resolve) => {
      if (this.multipv !== multipv) {
        this.send(`setoption name MultiPV value ${multipv}`);
        this.multipv = multipv;
      }
      const lines = [];
      let finished = false;
      const finish = (bestmove) => {
        if (finished) return;
        finished = true;
        clearTimeout(watchdog);
        this.listeners = this.listeners.filter((x) => x !== fn);
        resolve({ lines: lines.filter(Boolean), bestmove });
      };
      // Watchdog: if the engine never answers, use what it found and retire it.
      const watchdog = setTimeout(() => {
        this.send("stop");
        setTimeout(() => { if (!finished) { this.dead = true; finish(lines[0]?.move || null); } }, 3000);
      }, maxMs + 3000);
      const fn = (line) => {
        if (line.startsWith("info") && line.includes(" pv ") && line.includes(" score ")) {
          if (line.includes("lowerbound") || line.includes("upperbound")) return;
          const mpv = +(line.match(/ multipv (\d+)/)?.[1] || 1);
          const cp = line.match(/ score cp (-?\d+)/);
          const mate = line.match(/ score mate (-?\d+)/);
          const pv = line.split(" pv ")[1].trim().split(/\s+/);
          lines[mpv - 1] = {
            depth: +(line.match(/ depth (\d+)/)?.[1] || 0), pv, move: pv[0],
            cp: cp ? +cp[1] : null, mate: mate ? +mate[1] : null,
          };
        } else if (line.startsWith("bestmove")) {
          finish(line.split(" ")[1]);
        }
      };
      this.listeners.push(fn);
      this.send(`position fen ${fen}`);
      this.send(`go depth ${depth} movetime ${maxMs}${searchmoves?.length ? " searchmoves " + searchmoves.join(" ") : ""}`);
    });
    const p = this.queue.then(job);
    this.queue = p.catch(() => {});
    return p;
  }
  terminate() { this.worker.terminate(); }
}

export class EnginePool {
  constructor() {
    // Separate single-threaded engines, each on its own position. Measured on
    // this kind of machine, that beats multi-threaded engines at a fixed depth
    // (threads searching one position duplicate a lot of work), and going past
    // ~4 engines gains nothing because they compete for memory bandwidth.
    // Each engine needs ~150–200 MB of memory, so phones and low-memory
    // devices get fewer (deviceMemory is in GB; only some browsers report it).
    const cores = navigator.hardwareConcurrency || 4;
    const memory = navigator.deviceMemory || 8;
    const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    this.size = Math.max(1, Math.min(4, cores - 1));
    if (mobile || memory <= 4) this.size = Math.min(this.size, 2);
    if (memory <= 2) this.size = 1;
    this.threads = 1;
    this.label = `Stockfish 19 (full NNUE) · ${this.size} engines`;
    this.workers = [];
    this.generation = 0;
  }

  async start(onProgress) {
    await withEngineUrl(async (url) => {
      this.workers = Array.from({ length: this.size }, () => new EngineWorker(url));
      await Promise.all(this.workers.map((w) => w.init(this.threads, 64)));
    }, onProgress);
  }

  // Abort whatever job is running (its analyseAll resolves with null).
  abort() {
    this.generation++;
    this.workers.forEach((w) => w.send("stop"));
  }

  // jobs: array of fens, or of { fen, searchmoves }. Positions are handed out in
  // runs of consecutive moves so the hash table already holds the next tree.
  async analyseAll(jobs, depth, onProgress, maxMs = 8000) {
    const gen = this.generation;
    const results = new Array(jobs.length);
    const chunk = Math.max(2, Math.min(6, Math.ceil(jobs.length / (this.size * 3))));
    let next = 0, done = 0;
    const run = async (slot) => {
      while (gen === this.generation) {
        let w = this.workers[slot];
        if (w.dead) { // replace an engine that stopped responding
          w.terminate();
          w = this.workers[slot] = await withEngineUrl(async (url) => {
            const fresh = new EngineWorker(url);
            await fresh.init(this.threads, 64);
            return fresh;
          });
        }
        const start = next;
        if (start >= jobs.length) return;
        next += chunk;
        for (let i = start; i < Math.min(start + chunk, jobs.length) && gen === this.generation; i++) {
          const job = typeof jobs[i] === "string" ? { fen: jobs[i] } : jobs[i];
          results[i] = await w.analyse(job.fen, depth, job.searchmoves, maxMs);
          if (w.dead) break;
          if (gen !== this.generation) return;
          done++;
          onProgress?.(done, jobs.length, i, results[i]);
        }
      }
    };
    await Promise.all(this.workers.map((_, slot) => run(slot)));
    return gen === this.generation ? results : null;
  }
}

// A single extra engine for live analysis of moves you try on the board.
export function createEngine() {
  return withEngineUrl(async (url) => {
    const w = new EngineWorker(url);
    await w.init(1, 64);
    return w;
  });
}
