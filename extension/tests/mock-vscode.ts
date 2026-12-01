import fs from 'node:fs/promises';
import Module from 'node:module';
import path from 'node:path';

export interface MockDiagnosticCollectionData {
  name: string;
  entries: Map<string, MockDiagnostic[]>;
}

export class MockUri {
  public readonly scheme: string;
  public readonly path: string;
  public readonly fsPath: string;

  private constructor(scheme: string, fsPath: string) {
    this.scheme = scheme;
    this.fsPath = fsPath;
    this.path = fsPath;
  }

  public static file(fsPath: string): MockUri {
    return new MockUri('file', path.resolve(fsPath));
  }

  public static parse(val: string): MockUri {
    if (val.startsWith('file://')) {
      return new MockUri('file', val.slice('file://'.length));
    }
    return new MockUri('untitled', val);
  }

  public static joinPath(base: MockUri, ...parts: string[]): MockUri {
    return new MockUri(base.scheme, path.join(base.fsPath, ...parts));
  }

  public toString(): string {
    return `${this.scheme}://${this.fsPath}`;
  }
}

export class MockPosition {
  constructor(
    public readonly line: number,
    public readonly character: number
  ) {}
}

export class MockRange {
  public readonly start: MockPosition;
  public readonly end: MockPosition;

  constructor(
    startOrLine: MockPosition | number,
    endOrChar: MockPosition | number,
    endLine?: number,
    endChar?: number
  ) {
    if (typeof startOrLine === 'number') {
      this.start = new MockPosition(startOrLine, Number(endOrChar));
      this.end = new MockPosition(endLine ?? startOrLine, endChar ?? Number(endOrChar));
    } else {
      this.start = startOrLine;
      this.end = endOrChar as MockPosition;
    }
  }

  public intersection(other: MockRange): MockRange | undefined {
    const startAfter =
      other.start.line > this.start.line ||
      (other.start.line === this.start.line && other.start.character > this.start.character);
    const s = startAfter ? other.start : this.start;

    const endBefore =
      other.end.line < this.end.line ||
      (other.end.line === this.end.line && other.end.character < this.end.character);
    const e = endBefore ? other.end : this.end;

    if (e.line < s.line || (e.line === s.line && e.character < s.character)) {
      return undefined;
    }
    return new MockRange(s, e);
  }
}

export class MockThemeColor {
  constructor(public readonly id: string) {}
}

export class MockThemeIcon {
  constructor(
    public readonly id: string,
    public readonly color?: MockThemeColor
  ) {}
}

export class MockMarkdownString {
  public isTrusted = false;
  constructor(public value = '') {}
}

export class MockTreeItem {
  public id?: string;
  public description?: string;
  public tooltip?: string | MockMarkdownString;
  public contextValue?: string;
  public iconPath?: MockThemeIcon;
  public command?: { command: string; title: string; arguments?: unknown[] };

  constructor(
    public label: string,
    public collapsibleState: number = 0
  ) {}
}

export class MockDiagnostic {
  public source?: string;
  public code?: string | number;
  constructor(
    public range: MockRange,
    public message: string,
    public severity: number = 0
  ) {}
}

export class MockCodeActionKind {
  public static readonly Empty = new MockCodeActionKind('');
  public static readonly QuickFix = new MockCodeActionKind('quickfix');
  private constructor(public readonly value: string) {}
}

export class MockCodeAction {
  public diagnostics?: MockDiagnostic[];
  public isPreferred?: boolean;
  public command?: { command: string; title: string; arguments?: unknown[] };
  public edit?: MockWorkspaceEdit;

  constructor(
    public title: string,
    public kind?: MockCodeActionKind
  ) {}
}

export class MockWorkspaceEdit {
  public readonly replacements: Array<{ uri: MockUri; range: MockRange; newText: string }> = [];

  public replace(uri: MockUri, range: MockRange, newText: string): void {
    this.replacements.push({ uri, range, newText });
  }
}

export class MockEventEmitter<T> {
  private readonly listeners: Array<(e: T) => unknown> = [];
  public readonly event = (listener: (e: T) => unknown) => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        const idx = this.listeners.indexOf(listener);
        if (idx >= 0) this.listeners.splice(idx, 1);
      },
    };
  };

  public fire(data: T): void {
    for (const l of [...this.listeners]) {
      l(data);
    }
  }

  public dispose(): void {
    this.listeners.length = 0;
  }
}

export interface MockTextDocument {
  uri: MockUri;
  languageId: string;
  isDirty: boolean;
  getText(): string;
  save(): Promise<boolean>;
}

function applyRangeEdit(text: string, range: MockRange, newText: string): string {
  const lines = text.split('\n');
  const getOffset = (pos: MockPosition): number => {
    let off = 0;
    for (let i = 0; i < pos.line && i < lines.length; i += 1) {
      off += lines[i].length + 1;
    }
    return Math.min(text.length, off + pos.character);
  };
  const start = getOffset(range.start);
  const end = getOffset(range.end);
  return text.slice(0, start) + newText + text.slice(end);
}

export class MockVscodeHost {
  public isTrusted = false;
  public workspaceFolders: Array<{ uri: MockUri; name: string; index: number }> = [];
  public configValues = new Map<string, unknown>();
  public commands = new Map<string, (...args: unknown[]) => unknown>();
  public statusBarItems: Array<Record<string, unknown>> = [];
  public treeViews = new Map<string, { provider: unknown; view: Record<string, unknown> }>();
  public diagnosticCollections = new Map<string, Map<string, MockDiagnostic[]>>();
  public codeActionProviders: Array<{ selector: unknown; provider: { provideCodeActions: Function } }> = [];
  public openTextDocuments = new Map<string, { text: string; languageId: string; isDirty: boolean; diskBacked: boolean }>();
  public infoMessages: string[] = [];
  public warningMessages: string[] = [];
  public errorMessages: string[] = [];
  public clipboardText = '';
  public nextDialogConfirm: string | undefined = 'Apply Pruning';
  public nextOpenDialogUris: MockUri[] | undefined;
  public nextSaveDialogUri: MockUri | undefined;
  public shownDocuments: Array<{ uri: MockUri; content: string; languageId: string }> = [];

  private readonly trustEmitter = new MockEventEmitter<void>();
  private readonly configEmitter = new MockEventEmitter<{ affectsConfiguration: (s: string) => boolean }>();
  private readonly saveEmitter = new MockEventEmitter<MockTextDocument>();

  public grantTrust(): void {
    this.isTrusted = true;
    this.trustEmitter.fire();
  }

  public setConfig(key: string, value: unknown): void {
    this.configValues.set(key, value);
  }

  public fireConfigChange(section = 'mcpFootprint'): void {
    this.configEmitter.fire({
      affectsConfiguration: (s: string) => s === section || s.startsWith(`${section}.`),
    });
  }

  public createTextDocumentObj(uri: MockUri): MockTextDocument {
    const key = uri.toString();
    return {
      uri,
      get languageId() {
        return 'jsonc';
      },
      get isDirty() {
        return false;
      },
      getText: () => this.openTextDocuments.get(key)?.text ?? '',
      save: async () => true,
    };
  }

  public buildVscodeApi(): Record<string, unknown> {
    const host = this;

    return {
      Uri: MockUri,
      Position: MockPosition,
      Range: MockRange,
      Selection: MockRange,
      ThemeColor: MockThemeColor,
      ThemeIcon: MockThemeIcon,
      MarkdownString: MockMarkdownString,
      TreeItem: MockTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      StatusBarAlignment: { Left: 1, Right: 2 },
      DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
      Diagnostic: MockDiagnostic,
      CodeActionKind: MockCodeActionKind,
      CodeAction: MockCodeAction,
      WorkspaceEdit: MockWorkspaceEdit,
      EventEmitter: MockEventEmitter,
      commands: {
        registerCommand(id: string, cb: (...args: unknown[]) => unknown) {
          host.commands.set(id, cb);
          return { dispose: () => host.commands.delete(id) };
        },
        async executeCommand(id: string, ...args: unknown[]) {
          const fn = host.commands.get(id);
          if (!fn) throw new Error(`Command not found: ${id}`);
          return fn(...args);
        },
      },
      window: {
        createStatusBarItem(id: string, alignment: number, priority: number) {
          const item = {
            id,
            alignment,
            priority,
            name: '',
            text: '',
            tooltip: undefined as unknown,
            command: undefined as unknown,
            backgroundColor: undefined as unknown,
            visible: false,
            show() {
              this.visible = true;
            },
            hide() {
              this.visible = false;
            },
            dispose() {
              this.visible = false;
            },
          };
          host.statusBarItems.push(item);
          return item;
        },
        createTreeView(id: string, options: { treeDataProvider: unknown }) {
          const view = { id, dispose() {} };
          host.treeViews.set(id, { provider: options.treeDataProvider, view });
          return view;
        },
        async showInformationMessage(msg: string, ...rest: unknown[]) {
          host.infoMessages.push(msg);
          const buttons = rest.filter((r) => typeof r === 'string') as string[];
          if (buttons.length > 0) {
            return host.nextDialogConfirm;
          }
          return undefined;
        },
        async showWarningMessage(msg: string) {
          host.warningMessages.push(msg);
          return undefined;
        },
        async showErrorMessage(msg: string) {
          host.errorMessages.push(msg);
          return undefined;
        },
        async showOpenDialog() {
          return host.nextOpenDialogUris;
        },
        async showSaveDialog() {
          return host.nextSaveDialogUri;
        },
        async showTextDocument(doc: MockTextDocument) {
          host.shownDocuments.push({
            uri: doc.uri,
            content: doc.getText(),
            languageId: doc.languageId,
          });
          return { document: doc };
        },
      },
      workspace: {
        get isTrusted() {
          return host.isTrusted;
        },
        get workspaceFolders() {
          return host.workspaceFolders;
        },
        get textDocuments() {
          const docs: MockTextDocument[] = [];
          for (const [uriStr, entry] of host.openTextDocuments.entries()) {
            const uri = MockUri.parse(uriStr);
            docs.push({
              uri,
              languageId: entry.languageId,
              isDirty: entry.isDirty,
              getText: () => entry.text,
              save: async () => {
                if (entry.diskBacked) {
                  await fs.writeFile(uri.fsPath, entry.text, 'utf8');
                }
                entry.isDirty = false;
                return true;
              },
            });
          }
          return docs;
        },
        onDidGrantWorkspaceTrust: host.trustEmitter.event,
        onDidChangeConfiguration: host.configEmitter.event,
        onDidSaveTextDocument: host.saveEmitter.event,
        getConfiguration(section = '') {
          return {
            get<T>(key: string, defaultVal?: T): T {
              const full = section ? `${section}.${key}` : key;
              if (host.configValues.has(full)) {
                return host.configValues.get(full) as T;
              }
              return defaultVal as T;
            },
          };
        },
        createFileSystemWatcher() {
          const emptyEvent = () => ({ dispose() {} });
          return {
            onDidCreate: emptyEvent,
            onDidChange: emptyEvent,
            onDidDelete: emptyEvent,
            dispose() {},
          };
        },
        async openTextDocument(arg: MockUri | { content: string; language?: string }) {
          if (arg instanceof MockUri) {
            const key = arg.toString();
            let entry = host.openTextDocuments.get(key);
            if (!entry) {
              const text = await fs.readFile(arg.fsPath, 'utf8');
              const ext = path.extname(arg.fsPath).toLowerCase();
              entry = {
                text,
                languageId: ext === '.toml' ? 'toml' : ext === '.json' ? 'json' : 'jsonc',
                isDirty: false,
                diskBacked: true,
              };
              host.openTextDocuments.set(key, entry);
            }
            return {
              uri: arg,
              languageId: entry.languageId,
              get isDirty() {
                return entry!.isDirty;
              },
              getText: () => entry!.text,
              save: async () => {
                if (entry!.diskBacked) {
                  await fs.writeFile(arg.fsPath, entry!.text, 'utf8');
                }
                entry!.isDirty = false;
                return true;
              },
            };
          }
          const untitledUri = MockUri.parse(`untitled:export-${host.shownDocuments.length + 1}`);
          const doc: MockTextDocument = {
            uri: untitledUri,
            languageId: arg.language ?? 'plaintext',
            isDirty: false,
            getText: () => arg.content,
            save: async () => true,
          };
          return doc;
        },
        async applyEdit(edit: MockWorkspaceEdit) {
          const grouped = new Map<string, Array<{ uri: MockUri; range: MockRange; newText: string }>>();
          for (const rep of edit.replacements) {
            const key = rep.uri.toString();
            const list = grouped.get(key) ?? [];
            list.push(rep);
            grouped.set(key, list);
          }

          for (const [uriStr, reps] of grouped.entries()) {
            const uri = reps[0].uri;
            const open = host.openTextDocuments.get(uriStr);
            let text = open ? open.text : await fs.readFile(uri.fsPath, 'utf8');
            // Sort bottom-up so original-document line/char coordinates stay valid
            const sorted = [...reps].sort(
              (a, b) =>
                b.range.start.line - a.range.start.line ||
                b.range.start.character - a.range.start.character
            );
            for (const r of sorted) {
              text = applyRangeEdit(text, r.range, r.newText);
            }
            if (open) {
              open.text = text;
              open.isDirty = true;
            } else {
              await fs.writeFile(uri.fsPath, text, 'utf8');
            }
          }
          return true;
        },
      },
      languages: {
        createDiagnosticCollection(name: string) {
          const entries = new Map<string, MockDiagnostic[]>();
          host.diagnosticCollections.set(name, entries);
          return {
            name,
            set(uri: MockUri, diags: MockDiagnostic[]) {
              entries.set(uri.toString(), diags);
            },
            get(uri: MockUri) {
              return entries.get(uri.toString());
            },
            clear() {
              entries.clear();
            },
            dispose() {
              entries.clear();
            },
          };
        },
        registerCodeActionsProvider(selector: unknown, provider: { provideCodeActions: Function }) {
          host.codeActionProviders.push({ selector, provider });
          return { dispose() {} };
        },
      },
      env: {
        clipboard: {
          async writeText(text: string) {
            host.clipboardText = text;
          },
          async readText() {
            return host.clipboardText;
          },
        },
      },
    };
  }
}

export function installVscodeMock(host: MockVscodeHost): () => void {
  const api = host.buildVscodeApi();
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = mod._load;
  mod._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'vscode') {
      return api;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return () => {
    mod._load = originalLoad;
  };
}
