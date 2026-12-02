/**
 * Minimal in-process mock of the `vscode` module surface.
 *
 * Used only by scripts/smoke-test.js, which installs this file (via a shim in
 * node_modules/vscode) so that the compiled extension code can run outside VS
 * Code. The same module instance is shared between the harness and
 * out/extension.js because both resolve require('vscode') through the Node
 * module cache.
 */
'use strict';

const path = require('path');

const state = {
  commandHandlers: new Map(),
  infoMessages: [],
  clipboard: '',
  secrets: new Map(),
  /** What the next vscode.window.showWarningMessage modal resolves to */
  nextModalChoice: 'Allow',
  modalPrompts: 0,
  /** What the next vscode.window.showQuickPick resolves to */
  nextQuickPickChoice: undefined,
  quickPicks: 0,
  settings: {},
  folders: undefined,
};

function resetState() {
  state.commandHandlers.clear();
  state.infoMessages.length = 0;
  state.clipboard = '';
  state.secrets.clear();
  state.nextModalChoice = 'Allow';
  state.modalPrompts = 0;
  state.nextQuickPickChoice = undefined;
  state.quickPicks = 0;
  state.settings = {};
  state.folders = undefined;
}

const mock = {
  __state: state,
  __resetState: resetState,
  version: '1.85.0',
  env: {
    remoteName: null,
    clipboard: {
      async writeText(t) { state.clipboard = t; },
      async readText() { return state.clipboard; },
    },
  },
  commands: {
    registerCommand(name, cb) {
      state.commandHandlers.set(name, cb);
      return { dispose() { state.commandHandlers.delete(name); } };
    },
    async executeCommand(name, ...args) {
      const cb = state.commandHandlers.get(name);
      if (!cb) throw new Error(`command not registered: ${name}`);
      return cb(...args);
    },
  },
  window: {
    createOutputChannel() {
      return {
        lines: [],
        appendLine(l) { this.lines.push(l); },
        append(s) { this.lines.push(s); },
        show() {},
        clear() { this.lines.length = 0; },
        dispose() {},
      };
    },
    createStatusBarItem() {
      return {
        text: '', tooltip: '', command: '', backgroundColor: undefined,
        show() {}, dispose() {},
      };
    },
    showInformationMessage(msg) { state.infoMessages.push(String(msg)); },
    showWarningMessage(msg, options, ...items) {
      state.infoMessages.push(`WARN: ${msg}`);
      state.modalPrompts++;
      if (state.nextModalChoice === 'Deny') {
        // A dismissed/declined modal resolves with undefined in the real API
        return Promise.resolve(undefined);
      }
      // "User clicks the confirm button" → resolve with the last action label
      return Promise.resolve(items.length > 0 ? items[items.length - 1] : 'Allow');
    },
    showErrorMessage(msg) { state.infoMessages.push(`ERROR: ${msg}`); },
    showQuickPick(items, options) {
      state.infoMessages.push(`QUICKPICK: ${options?.placeHolder ?? ''}`);
      state.quickPicks++;
      return Promise.resolve(state.nextQuickPickChoice);
    },
    showInputBox() { return Promise.resolve(undefined); },
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor() { return { dispose() {} }; },
    registerWebviewViewProvider() { return { dispose() {} }; },
    onDidCloseTerminal() { return { dispose() {} }; },
    createTerminal() {
      return { name: '', show() {}, sendText() {}, dispose() {}, exitStatus: undefined };
    },
  },
  workspace: {
    get workspaceFolders() { return state.folders; },
    getConfiguration(section) {
      return {
        get(key, def) {
          const full = section ? `${section}.${key}` : key;
          return state.settings[full] !== undefined ? state.settings[full] : def;
        },
        // Persists into the mock settings store so get() sees the change
        update(key, value) {
          const full = section ? `${section}.${key}` : key;
          state.settings[full] = value;
          return Promise.resolve();
        },
      };
    },
    onDidChangeConfiguration(cb) { return { dispose() { void cb; } }; },
    asRelativePath(p) {
      const fsPath = typeof p === 'string' ? p : p.fsPath;
      const root = state.folders?.[0]?.uri.fsPath ?? '';
      return path.relative(root, fsPath);
    },
    findFiles() { return Promise.resolve([]); },
    fs: {
      async readFile() { throw new Error('mock: workspace.fs not used'); },
      async writeFile() { throw new Error('mock: workspace.fs not used'); },
    },
  },
  languages: {
    /** Returns [Uri, Diagnostic[]] pairs like the real API */
    getDiagnostics() { return []; },
  },
  Uri: {
    file(p) { return { fsPath: p, scheme: 'file', toString() { return `file://${p}`; } }; },
    joinPath(base, ...parts) { return mock.Uri.file(path.join(base.fsPath, ...parts)); },
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
  /** The real enum is numeric; our code does Severity[number] */
  DiagnosticSeverity: ['Error', 'Warning', 'Information', 'Hint'],
};

module.exports = mock;