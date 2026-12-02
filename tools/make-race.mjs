// Builds a race's sprite sheets from the human ones (public/characters/human_<class>.png):
// recolours the skin and draws the race's features (ears, fins, beard, shorter build).
// Usage: node tools/make-race.mjs <goblin|elf|dwarf|merfolk|all>
import fs from 'node:fs';
import { PNG } from 'pngjs';

const CLASSES = ['knight', 'tank', 'mage', 'assassin', 'cleric'];
const F = 32; // frame size
const OUTLINE = [0x1a, 0x16, 0x22];

// skin: hue (null keeps the human hue), saturation multiplier/addition, value multiplier.
// ear rows: [dy, pattern] for the right ear; column 0 sits on the head's edge, the left ear is mirrored.
// L/M/D = light/mid/dark skin, O = outline, A/B = the race's extra colours.
// theme/alt: hues each class's accent colour is turned to (alt when the class's own colour is already close to theme).
const RACES = {
  goblin: {
    theme: 18, alt: 300,
    skin: { hue: 92, satMul: 1.15, satAdd: 0.12, valMul: 0.86 },
    ear: [
      [-3, '....OO'],
      [-2, '...OLO'],
      [-1, '.OOLMO'],
      [0, 'MLLMO.'],
      [1, 'MDOO..'],
      [2, 'OO....'],
    ],
  },
  elf: {
    theme: 135, alt: 170,
    skin: { hue: null, satMul: 0.55, satAdd: 0, valMul: 1.04 },
    ear: [
      [-5, '....O'],
      [-4, '...OO'],
      [-3, '..OLO'],
      [-2, '.OLMO'],
      [-1, 'MLMO.'],
      [0, 'MMDO.'],
      [1, 'MDO..'],
      [2, 'OO...'],
    ],
  },
  merfolk: {
    theme: 222, alt: 190,
    skin: { hue: 186, satMul: 1.0, satAdd: 0.18, valMul: 0.9 },
    extra: { A: [0x9b, 0xf0, 0xe0], B: [0x2f, 0x9c, 0xa8] }, // fin membrane, fin spines
    ear: [
      [-4, '...O.O'],
      [-3, '..OBOB'],
      [-2, '.OABAB'],
      [-1, 'MABABO'],
      [0, 'MAAABO'],
      [1, 'MAAOO.'],
      [2, 'OOO...'],
    ],
  },
  dwarf: {
    theme: 350, alt: 45,
    skin: { hue: null, satMul: 1.12, satAdd: 0.02, valMul: 0.97 },
    beard: { L: [0xe0, 0x8e, 0x42], M: [0xb8, 0x62, 0x28], D: [0x7c, 0x3a, 0x18] },
    shorten: 2, // pixel rows taken out of the body
  },
};

// Each class's accent colour in the human sheets: hue centre, how far either side counts, min saturation/value.
const ACCENTS = {
  knight: { base: 210, width: 18, minSat: 0.45 },
  tank: { base: 228, width: 24, minSat: 0.1, maxSat: 0.5, satAdd: 0.18 }, // steel armour, tinted
  mage: { base: 291, width: 41, minSat: 0.2 },
  assassin: { base: 355, width: 15, minSat: 0.55 },
  cleric: { tint: 0.28, maxSat: 0.14, minVal: 0.62 }, // white robe, tinted; the gold stays
};

function hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const M = Math.max(r, g, b), m = Math.min(r, g, b), d = M - m;
  let h = 0;
  if (d) { if (M === r) h = ((g - b) / d) % 6; else if (M === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h *= 60; if (h < 0) h += 360; }
  return [h, M ? d / M : 0, M];
}
function rgb(h, s, v) {
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r + m, g + m, b + m].map((n) => Math.min(255, Math.round(n * 255)));
}
const isSkin = (r, g, b) => { const [h, s, v] = hsv(r, g, b); return h <= 32 && s >= 0.12 && s <= 0.62 && v >= 0.83; };

function build(race, cls) {
  const cfg = RACES[race];
  const recolour = (r, g, b) => {
    const [h, s, v] = hsv(r, g, b);
    return rgb(cfg.skin.hue ?? h, Math.min(1, s * cfg.skin.satMul + cfg.skin.satAdd), Math.min(1, v * cfg.skin.valMul));
  };
  const colours = { L: recolour(0xfb, 0xcb, 0xa0), M: recolour(0xf2, 0xa0, 0x78), D: recolour(0xd0, 0x78, 0x58), O: OUTLINE, ...cfg.extra };

  const img = PNG.sync.read(fs.readFileSync(`public/characters/human_${cls}.png`));
  const W = img.width;
  const at = (x, y) => (y * W + x) * 4;
  const px = (x, y) => img.data.subarray(at(x, y), at(x, y) + 4);
  const set = (x, y, c) => { const i = at(x, y); img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = 255; };
  const skinAt = (x, y) => { const p = px(x, y); return p[3] && isSkin(p[0], p[1], p[2]); };

  // The face in a front-facing frame: the biggest connected patch of skin in the top 22 rows.
  const face = (col) => {
    const seen = new Set();
    let best = [];
    for (let y = 0; y < 22; y++) for (let x = 0; x < F; x++) {
      if (seen.has(y * F + x) || !skinAt(col * F + x, y)) continue;
      const patch = [], stack = [[x, y]];
      seen.add(y * F + x);
      while (stack.length) {
        const [cx, cy] = stack.pop();
        patch.push([cx, cy]);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= F || ny >= 22 || seen.has(ny * F + nx) || !skinAt(col * F + nx, ny)) continue;
          seen.add(ny * F + nx);
          stack.push([nx, ny]);
        }
      }
      if (patch.length > best.length) best = patch;
    }
    return best;
  };
  const faceRows = (col) => {
    const ys = face(col).map(([, y]) => y);
    return ys.length ? [Math.min(...ys), Math.max(...ys)] : [6, 12];
  };

  // Shorter build: take rows out of the chest, a little below the chin, and drop everything above down.
  if (cfg.shorten) for (let col = 0; col < 8; col++) {
    const cut = faceRows(col)[1] + 3;
    for (let row = 0; row < 2; row++) for (let n = 0; n < cfg.shorten; n++) {
      const top = row * F, y0 = top + cut - n * 2; // every other row, so no single band is squashed
      for (let y = y0; y > top; y--) for (let x = col * F; x < col * F + F; x++) img.data.copyWithin(at(x, y), at(x, y - 1), at(x, y - 1) + 4);
      for (let x = col * F; x < col * F + F; x++) img.data.fill(0, at(x, top), at(x, top) + 4);
    }
  }

  const earY = [];
  for (let col = 0; col < 8; col++) { const [t, b] = faceRows(col); earY[col] = Math.round((t + b) / 2) - 1; }
  const faces = Array.from({ length: 8 }, (_, col) => face(col));

  // Class accent colours (knight tabard and cape, tank red trim, mage robe and hat, assassin sash, cleric gold).
  const acc = ACCENTS[cls];
  const dist = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
  const target = acc.base != null && dist(cfg.theme, acc.base) < 30 ? cfg.alt : cfg.theme;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < W; x++) {
    const p = px(x, y);
    if (!p[3] || isSkin(p[0], p[1], p[2])) continue;
    const [h, s, v] = hsv(p[0], p[1], p[2]);
    if (acc.tint) { if (s <= acc.maxSat && v >= acc.minVal) set(x, y, rgb(target, acc.tint * v, v)); continue; }
    if (dist(h, acc.base) <= acc.width && s >= acc.minSat && s <= (acc.maxSat ?? 1) && v >= (acc.minVal ?? 0))
      set(x, y, rgb((h - acc.base + target + 360) % 360, Math.min(1, s + (acc.satAdd ?? 0)), v));
  }

  // Recolour the skin.
  for (let y = 0; y < img.height; y++) for (let x = 0; x < W; x++) {
    const p = px(x, y);
    if (p[3] && isSkin(p[0], p[1], p[2])) set(x, y, recolour(p[0], p[1], p[2]));
  }

  // Ears: at ear height the widest opaque run is the head; one ear goes at each end.
  if (cfg.ear) for (let row = 0; row < 2; row++) for (let col = 0; col < 8; col++) {
    const y0 = row * F + earY[col], x0 = col * F;
    let best = [0, -1], start = -1;
    for (let x = 0; x <= F; x++) {
      const on = x < F && px(x0 + x, y0)[3];
      if (on && start < 0) start = x;
      if (!on && start >= 0) { if (x - start > best[1] - best[0]) best = [start, x - 1]; start = -1; }
    }
    for (const side of [1, -1]) {
      const edge = side === 1 ? best[1] : best[0];
      for (const [dy, line] of cfg.ear) [...line].forEach((ch, i) => {
        if (ch === '.') return;
        const x = edge + side * i, y = y0 + dy;
        if (x < 0 || x >= F || y < row * F || y >= row * F + F) return;
        set(x0 + x, y, colours[ch]);
      });
    }
  }

  // Beard (front view only): covers the bottom of the face and hangs a few rows below the chin, tapering.
  if (cfg.beard) for (let col = 0; col < 8; col++) {
    const pts = faces[col];
    if (!pts.length) continue;
    const bottom = Math.max(...pts.map(([, y]) => y));
    const lastRow = pts.filter(([, y]) => y === bottom).map(([x]) => x);
    let l = Math.min(...lastRow), r = Math.max(...lastRow);
    const cells = new Set();
    for (const [x, y] of pts) {
      if (y < bottom - 1) continue;
      const row = pts.filter(([, yy]) => yy === y).map(([xx]) => xx);
      if (x > Math.min(...row) && x < Math.max(...row)) cells.add(`${x},${y}`); // cheek edges stay skin
    }
    l++; r--;
    for (let k = 1; k <= 3 && l <= r; k++) {
      for (let x = l; x <= r; x++) cells.add(`${x},${bottom + k}`);
      if (k >= 2) { l++; r--; }
    }
    const has = (x, y) => cells.has(`${x},${y}`);
    for (const key of cells) {
      const [x, y] = key.split(',').map(Number);
      const edge = !has(x - 1, y) || !has(x + 1, y) || !has(x, y + 1);
      const streak = (x + y) % 3 === 0;
      set(col * F + x, y, edge ? cfg.beard.D : streak ? cfg.beard.L : cfg.beard.M);
    }
    for (const key of cells) {
      const [x, y] = key.split(',').map(Number);
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y + 1]]) {
        if (ny <= bottom || has(nx, ny) || nx < 0 || nx >= F || ny >= F - 1) continue;
        set(col * F + nx, ny, OUTLINE);
      }
    }
  }

  const out = `public/characters/${race}_${cls}.png`;
  const data = PNG.sync.write(img);
  for (let tries = 0; ; tries++) { // the dev server can hold a sheet open for a moment while it reads it
    try { fs.writeFileSync(out, data); break; } catch (e) { if (tries >= 20) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
  }
  console.log(`wrote ${out}`);
}

const arg = process.argv[2];
const races = arg === 'all' ? Object.keys(RACES) : [arg];
if (!races.every((r) => RACES[r])) {
  console.error(`Usage: node tools/make-race.mjs <${Object.keys(RACES).join('|')}|all>`);
  process.exit(1);
}
for (const race of races) for (const cls of CLASSES) build(race, cls);
