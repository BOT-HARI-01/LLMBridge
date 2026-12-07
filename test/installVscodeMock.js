/**
 * Shared installer for the in-process `vscode` mock shim.
 *
 * Several test files need `require('vscode')` / `import 'vscode'` to resolve to
 * test/vscodeMock.js. Each used to install (and delete) the shim on its own,
 * which raced when vitest ran the files in parallel: one file's cleanup deleted
 * the shim while another was still reading it.
 *
 * This helper installs once, writes atomically (temp file + rename), and only
 * removes the shim when the test process exits, so parallel files never fight
 * over it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const MOCK_DIR = path.join(REPO, 'node_modules', 'vscode');

function writeAtomic(file, contents) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

function install() {
  fs.mkdirSync(MOCK_DIR, { recursive: true });
  writeAtomic(
    path.join(MOCK_DIR, 'package.json'),
    JSON.stringify({ name: 'vscode', version: '0.0.0-mock', main: 'index.js' }, null, 2)
  );
  writeAtomic(
    path.join(MOCK_DIR, 'index.js'),
    `module.exports = require('../../test/vscodeMock.js');\n`
  );
}

// Install if missing (or half-written by an older run), otherwise leave it be
if (!fs.existsSync(path.join(MOCK_DIR, 'index.js'))) install();

/** Remove the shim again. Only called from afterAll, with test files serialized. */
function remove() {
  try {
    fs.rmSync(MOCK_DIR, { recursive: true, force: true });
  } catch {
    // best effort: a leftover shim is harmless, tests re-install on demand
  }
}

module.exports = { MOCK_DIR, install, remove };