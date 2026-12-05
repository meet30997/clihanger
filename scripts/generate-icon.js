'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const LAVENDER = '#D8D1EC';
const INK = '#30293D';

// Three stacked sessions; the front one carries the prompt.
const card = (x, y) => `<rect x="${x}" y="${y}" width="46" height="36" rx="8"/>`;
const prompt = '<polyline points="29,51 36,58 29,65" fill="none" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>'
  + '<rect x="40" y="61" width="12" height="4.5" rx="2.25"/>';
const tile = `<rect x="6" y="6" width="88" height="88" rx="20" fill="${LAVENDER}"/>`;
const stack = `<g fill="#9C91BE">${card(34, 20)}</g><g fill="#655A85">${card(27, 30)}</g><g fill="${INK}">${card(20, 40)}</g>`
  + `<g fill="${LAVENDER}" stroke="${LAVENDER}">${prompt}</g>`;

// One-colour version for the menu-bar template image, which keeps only alpha.
// Each card is cut back where the card in front of it sits, leaving a clear seam,
// and the prompt is cut out of the front card.
const seam = (x, y) => `<rect x="${x - 3.5}" y="${y - 3.5}" width="53" height="43" rx="11" fill="#000"/>`;
const mono = `<defs>
  <mask id="back"><rect width="100" height="100" fill="#fff"/>${seam(27, 30)}</mask>
  <mask id="middle"><rect width="100" height="100" fill="#fff"/>${seam(20, 40)}</mask>
  <mask id="front"><rect width="100" height="100" fill="#fff"/><g fill="#000" stroke="#000">${prompt}</g></mask>
</defs>
<g fill="#FFFFFF"><g mask="url(#back)">${card(34, 20)}</g><g mask="url(#middle)">${card(27, 30)}</g><g mask="url(#front)">${card(20, 40)}</g></g>`;

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'clihanger-icon-'));

function render(file, size, viewBox, body) {
  const svg = path.join(temporary, 'icon.svg');
  fs.writeFileSync(svg, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${viewBox}">${body}</svg>`);
  execFileSync('/usr/bin/sips', ['-s', 'format', 'png', svg, '--out', path.join(root, file)], { stdio: 'ignore' });
}

try {
  render('assets/icon.png', 1024, '0 0 100 100', tile + stack);
  render('src/renderer/app-icon.png', 256, '6 6 88 88', tile + stack);
  render('src/renderer/brand-mark.png', 128, '18 18 64 64', mono);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
