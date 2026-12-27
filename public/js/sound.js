// A synthesized "water ripple" chime for Brilliant moves (Web Audio, no sound files).

let ctx = null;
let enabled = localStorage.getItem("sound") !== "off";

export function soundEnabled() { return enabled; }
export function setSoundEnabled(on) {
  enabled = on;
  localStorage.setItem("sound", on ? "on" : "off");
}

// Browsers only allow audio after a user gesture, so unlock on the first one.
function unlock() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
}
["pointerdown", "keydown"].forEach((ev) => window.addEventListener(ev, unlock, { capture: true }));

export function playRipple() {
  if (!enabled) return;
  unlock();
  const t = ctx.currentTime + 0.02;

  const master = ctx.createGain();
  master.gain.value = 0.55;
  // Echo tail: a feedback delay through a lowpass makes the sound "spread out".
  const delay = ctx.createDelay(1);
  delay.delayTime.value = 0.16;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.38;
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 3200;
  master.connect(ctx.destination);
  master.connect(delay);
  delay.connect(tone);
  tone.connect(feedback);
  feedback.connect(delay);
  tone.connect(ctx.destination);

  // 1) The "drop": a quick downward pitch sweep.
  const drop = ctx.createOscillator();
  const dropGain = ctx.createGain();
  drop.type = "sine";
  drop.frequency.setValueAtTime(1500, t);
  drop.frequency.exponentialRampToValueAtTime(380, t + 0.14);
  dropGain.gain.setValueAtTime(0.0001, t);
  dropGain.gain.exponentialRampToValueAtTime(0.5, t + 0.01);
  dropGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
  drop.connect(dropGain).connect(master);
  drop.start(t);
  drop.stop(t + 0.25);

  // 2) The shimmer: bell-like partials, each rising slightly with a gentle wobble.
  [659.25, 987.77, 1318.5, 1975.5].forEach((f, i) => {
    const start = t + 0.06 + i * 0.07;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(f * 0.97, start);
    osc.frequency.exponentialRampToValueAtTime(f, start + 0.3);
    lfo.frequency.value = 5 + i;
    lfoGain.gain.value = f * 0.006;
    lfo.connect(lfoGain).connect(osc.frequency);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(0.22 / (i + 1) + 0.05, start + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, start + 1.4);
    osc.connect(g).connect(master);
    osc.start(start); lfo.start(start);
    osc.stop(start + 1.5); lfo.stop(start + 1.5);
  });

  // Let the echo die out, then disconnect.
  setTimeout(() => { master.disconnect(); feedback.disconnect(); tone.disconnect(); delay.disconnect(); }, 4000);
}

// Piece sounds: two hard marbles striking. A real collision is a very sharp
// click, then a few short metallic "ting" modes at inharmonic ratios (like a
// struck steel bar), over a small thud from the board for weight.
let bus = null;
function getBus() {
  if (bus) return bus;
  // Light compression keeps the click punchy without clipping.
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14; comp.knee.value = 6; comp.ratio.value = 4;
  comp.attack.value = 0.001; comp.release.value = 0.08;
  const out = ctx.createGain();
  out.gain.value = 0.9;
  comp.connect(out).connect(ctx.destination);
  bus = comp;
  return bus;
}

function clack(t, { pitch = 1, gain = 1, ring = 1, body = 0.5 } = {}) {
  const dest = getBus();

  // 1) The contact click: 3 ms of bright noise.
  const n = Math.floor(ctx.sampleRate * 0.004);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
  const click = ctx.createBufferSource();
  click.buffer = buf;
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass"; hp.frequency.value = 2500;
  const cg = ctx.createGain();
  cg.gain.value = 0.9 * gain;
  click.connect(hp).connect(cg).connect(dest);
  click.start(t);

  // 2) The metallic ring: free-bar mode ratios 1 : 2.76 : 5.40 : 8.93.
  const f0 = 2350 * pitch * (0.98 + Math.random() * 0.04); // tiny variation, no two clicks identical
  [[1, 0.55, 0.085], [2.76, 0.32, 0.055], [5.4, 0.18, 0.035], [8.93, 0.1, 0.022]].forEach(([ratio, amp, decay]) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.value = f0 * ratio;
    const len = decay * ring;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(amp * gain, t + 0.0008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(g).connect(dest);
    o.start(t); o.stop(t + len + 0.01);
  });

  // 3) The weight: a short low thud from the board.
  if (body > 0) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(240, t);
    o.frequency.exponentialRampToValueAtTime(110, t + 0.05);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(body * gain, t + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
    o.connect(g).connect(dest);
    o.start(t); o.stop(t + 0.08);
  }
}

export function playMove(kind = "move") {
  if (!enabled) return;
  unlock();
  const t = ctx.currentTime + 0.005;
  if (kind === "capture") {
    // marble hits marble: a hard strike, then the second one answering
    clack(t, { pitch: 0.92, gain: 1, ring: 1.3, body: 0.7 });
    clack(t + 0.028, { pitch: 1.18, gain: 0.7, ring: 1.1, body: 0.25 });
  } else if (kind === "castle") {
    clack(t, { gain: 0.85 });
    clack(t + 0.12, { pitch: 1.06, gain: 0.85 });
  } else if (kind === "check") {
    clack(t, { pitch: 1.05, gain: 1, body: 0.6 });
    clack(t + 0.06, { pitch: 1.6, gain: 0.45, ring: 3, body: 0 }); // a brighter ring that hangs on
  } else {
    clack(t);
  }
}

export function moveSoundKind(move) {
  if (move.san.includes("+") || move.san.includes("#")) return "check";
  if (move.flags.includes("k") || move.flags.includes("q")) return "castle";
  if (move.captured) return "capture";
  return "move";
}
