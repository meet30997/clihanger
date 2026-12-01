'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
// Opposing corners frame a shared opening. The diagonal ends leave two clear seams.
const frame = 'M 28 28 H 63 L 53 38 H 38 V 53 L 28 63 Z M 72 72 H 37 L 47 62 H 62 V 47 L 72 37 Z';
const tile = '<rect x="6" y="6" width="88" height="88" rx="20" fill="#D8D1EC"/>';
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'clihanger-icon-'));

function render(file, size, viewBox, background, ink) {
  const svg = path.join(temporary, 'icon.svg');
  fs.writeFileSync(svg, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${viewBox}">
    ${background}<path fill="${ink}" d="${frame}"/>
  </svg>`);
  execFileSync('/usr/bin/sips', ['-s', 'format', 'png', svg, '--out', path.join(root, file)]);
}

try {
  render('assets/icon.png', 1024, '0 0 100 100', tile, '#30293D');
  render('src/renderer/app-icon.png', 256, '6 6 88 88', tile, '#30293D');
  render('src/renderer/brand-mark.png', 128, '25 25 50 50', '', '#FFFFFF');
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
