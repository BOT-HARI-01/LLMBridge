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
  /**
   * The action the next showWarningMessage resolves with: a button label,
   * '__deny__' for a dismissed modal, or an array of them scripted over several
   * modals. Lets a test choose "Run installer" instead of the default
   * last-item behaviour.
   */
  nextWarningChoice: undefined,
  modalPrompts: 0,
  /** Every terminal createTerminal() returned, in order — asserts what ran */
  terminals: [],
  /** Every showWarningMessage call: message, whether it was modal, and the actions */
  warningModals: [],
  /** Handlers registered through window.onDidCloseTerminal */
  terminalCloseHandlers: [],
  /** What the next showOpenDialog resolves to (Uri[], or undefined = cancelled) */
  nextOpenDialogResult: undefined,
  /** Options showOpenDialog was called with, in order */
  openDialogOptions: [],
  /** Webview view providers, by view type */
  webviewProviders: new Map(),
  /** Every status bar item createStatusBarItem returned, in order */
  statusBarItems: [],
  /** Commands executed through executeCommand, in order (for the focus no-op) */
  executedCommands: [],
  /** Messages posted to the resolved webview, in order */
  webviewMessages: [],
  /** What the next vscode.window.showQuickPick resolves to */
  nextQuickPickChoice: undefined,
  quickPicks: 0,
  settings: {},
  folders: undefined,
  /** Results for vscode.workspace.findFiles when set (Uri[] — simulates multi-root) */
  findFiles: undefined,
  /** Document symbols for executeDocumentSymbolProvider, keyed by absolute file path */
  symbolsByFile: new Map(),
  /** SymbolInformation[] returned by executeWorkspaceSymbolProvider */
  workspaceSymbols: [],
  /** Locations for executeDefinitionProvider, keyed by `<abs path>:<line>:<char>` */
  definitionsByPosition: new Map(),
  /** Locations for executeDefinitionProvider, keyed by absolute file path (fallback) */
  definitionsByPath: new Map(),
  /** Locations for executeReferenceProvider, keyed by `<abs path>:<line>:<char>` */
  referencesByPosition: new Map(),
  /** Locations for executeReferenceProvider, keyed by absolute file path (fallback) */
  referencesByPath: new Map(),
  /** Hovers for executeHoverProvider, keyed by `<abs path>:<line>:<char>` */
  hoverByPosition: new Map(),
  /** Hovers for executeHoverProvider, keyed by absolute file path (fallback) */
  hoverByPath: new Map(),

  // ---- vscode.debug ----
  /** The active debug session, or undefined (vscode.debug.activeDebugSession) */
  activeDebugSession: undefined,
  /** Every breakpoint in the editor (vscode.debug.breakpoints) */
  breakpoints: [],
  /** Results for debug session customRequest, keyed by DAP command name */
  debugResults: {},
  /** Every customRequest(command, args) received, in order — lets tests assert the DAP traffic */
  debugRequests: [],
  /** Every config passed to startDebugging, in order */
  debugStartConfigs: [],
  /** Session ids stopDebugging was called with ('all' when called with no session) */
  debugStopped: [],
  /** When true, startDebugging resolves false without starting anything */
  debugStartFails: false,
  /**
   * Milliseconds before startDebugging makes the session active. Non-zero
   * reproduces a slow launch: startDebugging resolves true while the OLD
   * session is still the active one.
   */
  debugStartDelayMs: 0,
  nextBreakpointId: 1,
  nextDebugSessionId: 1,
};

function resetState() {
  state.commandHandlers.clear();
  state.infoMessages.length = 0;
  state.clipboard = '';
  state.secrets.clear();
  state.nextModalChoice = 'Allow';
  state.nextWarningChoice = undefined;
  state.modalPrompts = 0;
  state.nextQuickPickChoice = undefined;
  state.quickPicks = 0;
  state.terminals.length = 0;
  state.terminalCloseHandlers.length = 0;
  state.warningModals.length = 0;
  state.nextOpenDialogResult = undefined;
  state.openDialogOptions.length = 0;
  state.webviewProviders.clear();
  state.webviewMessages.length = 0;
  state.statusBarItems.length = 0;
  state.executedCommands.length = 0;
  state.settings = {};
  state.folders = undefined;
  state.findFiles = undefined;
  state.symbolsByFile.clear();
  state.workspaceSymbols = [];
  state.definitionsByPosition.clear();
  state.definitionsByPath.clear();
  state.referencesByPosition.clear();
  state.referencesByPath.clear();
  state.hoverByPosition.clear();
  state.hoverByPath.clear();
  state.activeDebugSession = undefined;
  state.breakpoints.length = 0;
  state.debugResults = {};
  state.debugRequests.length = 0;
  state.debugStartConfigs.length = 0;
  state.debugStopped.length = 0;
  state.debugStartFails = false;
  state.debugStartDelayMs = 0;
  state.nextBreakpointId = 1;
  state.nextDebugSessionId = 1;
}

/**
 * The base class of every breakpoint. VS Code assigns the `id` when the
 * breakpoint is constructed, exactly like this mock does.
 */
class MockBreakpoint {
  constructor(enabled, condition, hitCondition, logMessage) {
    this.id = `bp-${state.nextBreakpointId++}`;
    this.enabled = enabled !== false;
    this.condition = condition;
    this.hitCondition = hitCondition;
    this.logMessage = logMessage;
  }
}

/** A breakpoint at a source location — what SourceBreakpoint callers add */
class MockSourceBreakpoint extends MockBreakpoint {
  constructor(location, enabled, condition, hitCondition, logMessage) {
    super(enabled, condition, hitCondition, logMessage);
    this.location = location;
  }
}

/**
 * A mock DebugSession: id/type/name come from the configuration it was started
 * with, and `customRequest` answers from `state.debugResults[command]` (a plain
 * object, or a function of the args for dynamic replies), recording the call so
 * tests can assert which DAP command the tool actually sent. An unconfigured
 * command resolves to `{}` — the "adapter has nothing to say" path.
 */
function createDebugSession(config) {
  const type = (config && typeof config.type === 'string' && config.type) || 'node';
  const name = (config && typeof config.name === 'string' && config.name) || `${type}: launch`;
  const id = `debug-session-${state.nextDebugSessionId++}`;
  return {
    id,
    type,
    name,
    workspaceFolder: state.folders?.[0],
    configuration: config ?? {},
    async customRequest(command, args) {
      const payload = args ?? {};
      state.debugRequests.push({ command: String(command), args: payload, sessionId: id });
      const configured = state.debugResults[command];
      if (typeof configured === 'function') return configured(payload);
      return configured === undefined ? {} : configured;
    },
    async getDebugProtocolBreakpoint() { return undefined; },
  };
}

/** Uri-ish or plain string → absolute path */
function toFsPath(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value.fsPath === 'string') return value.fsPath;
  return undefined;
}

/** Position-ish → key usable in the provider fixture maps */
function positionKey(uri, position) {
  const fsPath = toFsPath(uri);
  const line = position && typeof position.line === 'number' ? position.line : 0;
  const character = position && typeof position.character === 'number' ? position.character : 0;
  return `${fsPath}:${line}:${character}`;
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
      state.executedCommands.push(name);
      const cb = state.commandHandlers.get(name);
      if (cb) return cb(...args);

      // Focusing a webview view is a workbench concern with no observable
      // effect here: treat it as a no-op so fallback paths are deterministic.
      if (name === 'llmbridge.connector.focus') return undefined;

      // Language providers: configurable fixtures from state, like the real API
      if (name === 'vscode.executeDocumentSymbolProvider') {
        const fsPath = toFsPath(args[0]);
        return state.symbolsByFile.get(fsPath) ?? [];
      }
      if (name === 'vscode.executeWorkspaceSymbolProvider') {
        const query = String(args[0] ?? '').toLowerCase();
        if (!query) return state.workspaceSymbols;
        return state.workspaceSymbols.filter((s) => String(s?.name ?? '').toLowerCase().includes(query));
      }
      if (name === 'vscode.executeDefinitionProvider') {
        const key = positionKey(args[0], args[1]);
        const fsPath = toFsPath(args[0]);
        return state.definitionsByPosition.get(key) ?? state.definitionsByPath.get(fsPath) ?? [];
      }
      if (name === 'vscode.executeReferenceProvider') {
        const key = positionKey(args[0], args[1]);
        const fsPath = toFsPath(args[0]);
        return state.referencesByPosition.get(key) ?? state.referencesByPath.get(fsPath) ?? [];
      }
      if (name === 'vscode.executeHoverProvider') {
        const key = positionKey(args[0], args[1]);
        const fsPath = toFsPath(args[0]);
        return state.hoverByPosition.get(key) ?? state.hoverByPath.get(fsPath) ?? [];
      }

      throw new Error(`command not registered: ${name}`);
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
    createStatusBarItem(alignment, priority) {
      const item = {
        alignment, priority,
        text: '', tooltip: '', command: '', backgroundColor: undefined,
        visible: false,
        show() { this.visible = true; },
        hide() { this.visible = false; },
        dispose() { this.visible = false; },
      };
      state.statusBarItems.push(item);
      return item;
    },
    showInformationMessage(msg) { state.infoMessages.push(String(msg)); },
    showWarningMessage(msg, options, ...items) {
      state.infoMessages.push(`WARN: ${msg}`);
      state.modalPrompts++;
      state.warningModals.push({ message: String(msg), modal: !!options?.modal, items });
      if (state.nextWarningChoice !== undefined) {
        // A single action (one-shot) or a scripted sequence of actions, so a
        // flow through several modals can be driven from one test.
        const raw = state.nextWarningChoice;
        const chosen = Array.isArray(raw) ? raw[0] : raw;
        if (Array.isArray(raw)) {
          state.nextWarningChoice = raw.length > 1 ? raw.slice(1) : undefined;
        } else {
          state.nextWarningChoice = undefined;
        }
        return Promise.resolve(chosen === '__deny__' ? undefined : chosen);
      }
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
    /**
     * Real API: showOpenDialog(options) → Uri[] | undefined.
     * Answers from state.nextOpenDialogResult so a test can pick a file.
     */
    async showOpenDialog(options) {
      state.openDialogOptions.push(options ?? {});
      return state.nextOpenDialogResult;
    },
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor() { return { dispose() {} }; },
    registerWebviewViewProvider(viewType, provider) {
      state.webviewProviders.set(viewType, provider);
      return { dispose() { state.webviewProviders.delete(viewType); } };
    },
    onDidCloseTerminal(cb) {
      state.terminalCloseHandlers.push(cb);
      return { dispose() { state.terminalCloseHandlers = state.terminalCloseHandlers.filter((h) => h !== cb); } };
    },
    /** Fire the close event, as VS Code does when the user closes a terminal */
    __closeTerminal(terminal) {
      for (const cb of state.terminalCloseHandlers.slice()) cb(terminal);
    },
    /** createTerminal(options): records everything sent to it, for assertions */
    createTerminal(options) {
      const terminal = {
        name: options?.name ?? '',
        options: options ?? {},
        sent: [],
        shown: 0,
        show() { this.shown++; },
        sendText(text) { this.sent.push(String(text)); },
        dispose() {},
        exitStatus: undefined,
      };
      state.terminals.push(terminal);
      return terminal;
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
    /**
     * Real API: findFiles(include, exclude?, maxResults?, token?) → Uri[].
     * Returns state.findFiles when configured so multi-root workspaces (and
     * truncation) can be simulated outside VS Code.
     */
    async findFiles(include, exclude, maxResults) {
      if (state.findFiles === undefined) return [];
      const uris = state.findFiles;
      void include;
      void exclude;
      void maxResults;
      return uris;
    },
    fs: {
      async readFile() { throw new Error('mock: workspace.fs not used'); },
      async writeFile() { throw new Error('mock: workspace.fs not used'); },
    },
  },
  languages: {
    /** Returns [Uri, Diagnostic[]] pairs like the real API */
    getDiagnostics() { return []; },
  },
  /**
   * The real Debug API: `activeDebugSession` is state-backed so a test can
   * observe start/stop without an actual debug adapter.
   */
  debug: {
    get activeDebugSession() { return state.activeDebugSession; },
    get breakpoints() { return state.breakpoints; },
    /** Real API: startDebugging(folder, config, options?) → boolean */
    async startDebugging(folder, config) {
      state.debugStartConfigs.push({ folder: toFsPath(folder), config });
      if (state.debugStartFails) return false;
      // Like the extension host, this resolves before the session is active when
      // a start delay is configured, so callers must poll for the new session.
      const session = createDebugSession(config);
      if (state.debugStartDelayMs > 0) {
        setTimeout(() => { state.activeDebugSession = session; }, state.debugStartDelayMs);
      } else {
        state.activeDebugSession = session;
      }
      return true;
    },
    /** Real API: stopDebugging(session?) — stops the session, or all when omitted */
    async stopDebugging(session) {
      state.debugStopped.push(session?.id ?? state.activeDebugSession?.id ?? 'all');
      state.activeDebugSession = undefined;
    },
    addBreakpoints(breakpoints) {
      for (const bp of breakpoints ?? []) state.breakpoints.push(bp);
    },
    removeBreakpoints(breakpoints) {
      for (const bp of breakpoints ?? []) {
        let index = state.breakpoints.indexOf(bp);
        if (index === -1 && bp && typeof bp.id === 'string') {
          index = state.breakpoints.findIndex((existing) => existing.id === bp.id);
        }
        if (index !== -1) state.breakpoints.splice(index, 1);
      }
    },
    /**
     * Session events are no-ops here: the tools read `activeDebugSession`
     * directly, so nothing in the extension subscribes.
     */
    onDidStartDebugSession() { return { dispose() {} }; },
    onDidTerminateDebugSession() { return { dispose() {} }; },
    onDidChangeActiveDebugSession() { return { dispose() {} }; },
    onDidChangeBreakpoints() { return { dispose() {} }; },
    onDidReceiveDebugSessionCustomEvent() { return { dispose() {} }; },
  },
  Uri: {
    file(p) { return { fsPath: p, scheme: 'file', toString() { return `file://${p}`; } }; },
    joinPath(base, ...parts) { return mock.Uri.file(path.join(base.fsPath, ...parts)); },
  },
  /**
   * A mock WebviewView: postMessage, the ready-message handler and view
   * disposal are all observable, so a smoke test can drive the panel and read
   * its state.
   */
  __createWebviewView() {
    const webview = {
      options: {},
      html: '',
      onDidReceiveMessage(handler) { webview.__onMessage = handler; },
      postMessage(message) { state.webviewMessages.push(message); },
    };
    const view = {
      webview,
      show() { this.shown = true; },
      shown: false,
      onDidDispose(handler) { this.__onDispose = handler; return { dispose() {} }; },
      /** Fire the dispose event, as VS Code does when the sidebar closes */
      __fireDispose() { if (typeof this.__onDispose === 'function') this.__onDispose(); },
    };
    return view;
  },
  /** 0-based position in a document */
  Position: class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
    isBefore(other) { return this.line < other.line || (this.line === other.line && this.character < other.character); }
  },
  /** start/end positions; accepts Position, [line, char] tuples or {line, character} */
  Range: class Range {
    constructor(start, end) {
      const toPos = (v) => (Array.isArray(v) ? new mock.Position(v[0], v[1]) : v);
      this.start = toPos(start);
      this.end = end === undefined ? this.start : toPos(end);
    }
  },
  /** uri + range — what Location-based providers return */
  Location: class Location {
    constructor(uri, rangeOrPosition) {
      this.uri = uri;
      this.range = rangeOrPosition instanceof mock.Range ? rangeOrPosition : new mock.Range(rangeOrPosition);
    }
  },
  /** Base breakpoint: enabled/condition/hitCondition/logMessage plus an id */
  Breakpoint: MockBreakpoint,
  /** A breakpoint at a source location (the only one the debug tools create) */
  SourceBreakpoint: MockSourceBreakpoint,
  /** Breakpoint at a function name — shape only, never created by the tools */
  FunctionBreakpoint: class FunctionBreakpoint extends MockBreakpoint {
    constructor(name, enabled, condition, hitCondition, logMessage) {
      super(enabled, condition, hitCondition, logMessage);
      this.name = name;
    }
  },
  /**
   * The real SymbolKind numeric enum (bidirectional: SymbolKind[20] === 'Function').
   * Used by the DocumentSymbol / SymbolInformation fixtures below.
   */
  SymbolKind: (() => {
    const names = [
      'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property', 'Field',
      'Constructor', 'Enum', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Key',
      'Null', 'EnumMember', 'Variable', 'Constant', 'Function', 'TypeParameter',
      'Interface', 'Operator', 'Event', 'Struct',
    ];
    const kind = {};
    names.forEach((name, index) => {
      kind[name] = index;
      kind[index] = name;
    });
    return kind;
  })(),
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
  /** The real enum is numeric; our code does Severity[number] */
  DiagnosticSeverity: ['Error', 'Warning', 'Information', 'Hint'],
};

module.exports = mock;