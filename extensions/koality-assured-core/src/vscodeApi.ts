import { createRequire } from "node:module";

export interface Disposable {
  dispose(): void;
}

export type Event<T> = (listener: (e: T) => void) => Disposable;

export interface EventEmitter<T> extends Disposable {
  readonly event: Event<T>;
  fire(data: T): void;
}

export interface ThemeColor {
  readonly id: string;
}

export interface ThemeIcon {
  readonly id: string;
  readonly color?: ThemeColor;
}

export interface Command {
  command: string;
  title: string;
  arguments?: unknown[];
}

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const;

export type TreeItemCollapsibleStateValue =
  (typeof TreeItemCollapsibleState)[keyof typeof TreeItemCollapsibleState];

export interface TreeItem {
  label?: string;
  id?: string;
  description?: string;
  tooltip?: string;
  collapsibleState?: TreeItemCollapsibleStateValue;
  iconPath?: ThemeIcon;
  contextValue?: string;
  command?: Command;
}

export interface TreeDataProvider<T> {
  readonly onDidChangeTreeData?: Event<T | undefined | null | void>;
  getTreeItem(element: T): TreeItem | Promise<TreeItem>;
  getChildren(element?: T): T[] | Promise<T[]>;
}

export interface CancellationToken {
  readonly isCancellationRequested: boolean;
}

export interface WebviewOptions {
  enableScripts?: boolean;
  localResourceRoots?: ReadonlyArray<unknown>;
}

export interface Webview {
  options: WebviewOptions;
  html: string;
  cspSource: string;
  postMessage(message: unknown): Promise<boolean> | boolean;
  onDidReceiveMessage: Event<unknown>;
}

export interface WebviewView {
  readonly webview: Webview;
  readonly title?: string;
  description?: string;
  show?(preserveFocus?: boolean): void;
  onDidDispose?: Event<void>;
}

export interface WebviewViewResolveContext {
  readonly state?: unknown;
}

export interface WebviewViewProvider {
  resolveWebviewView(
    webviewView: WebviewView,
    context: WebviewViewResolveContext,
    token: CancellationToken
  ): void | Promise<void>;
}

export interface WebviewPanelLike {
  readonly webview: Webview;
  title?: string;
  dispose(): void;
  onDidDispose?: Event<void>;
}

export type WebviewPanelShowOptions = {
  readonly viewColumn?: unknown;
  readonly preserveFocus?: boolean;
};

export const StatusBarAlignment = {
  Left: 1,
  Right: 2,
} as const;

export type StatusBarAlignmentValue =
  (typeof StatusBarAlignment)[keyof typeof StatusBarAlignment];

export interface StatusBarItem extends Disposable {
  text: string;
  tooltip?: string;
  command?: string | Command;
  color?: string | ThemeColor;
  backgroundColor?: ThemeColor;
  name?: string;
  show(): void;
  hide(): void;
}

export interface WorkspaceState {
  get<T>(key: string, defaultValue?: T): T;
  update(key: string, value: unknown): Promise<void> | void;
}

export interface ExtensionContext {
  readonly subscriptions: Disposable[];
  readonly extensionUri?: unknown;
  readonly globalStorageUri?: unknown;
  readonly workspaceState?: WorkspaceState;
}

export interface UriLike {
  readonly scheme: string;
  readonly authority?: string;
  readonly path?: string;
  readonly query?: string;
  readonly fragment?: string;
  readonly fsPath?: string;
  toString(): string;
}

export const FileType = {
  Unknown: 0,
  File: 1,
  Directory: 2,
  SymbolicLink: 64,
} as const;

export interface FileStat {
  readonly type: number;
  readonly ctime: number;
  readonly mtime: number;
  readonly size: number;
}

export interface FileChangeEvent {
  readonly type: number;
  readonly uri: UriLike;
}

export interface FileSystemProvider extends Disposable {
  readonly onDidChangeFile: Event<FileChangeEvent[]>;
  watch(uri: UriLike, options?: { readonly recursive?: boolean; readonly excludes?: readonly string[] }): Disposable;
  stat(uri: UriLike): FileStat | Promise<FileStat>;
  readFile(uri: UriLike): Uint8Array | Promise<Uint8Array>;
  readDirectory?(uri: UriLike): Array<[string, number]> | Promise<Array<[string, number]>>;
  createDirectory?(uri: UriLike): void | Promise<void>;
  writeFile?(uri: UriLike, content: Uint8Array, options?: { readonly create?: boolean; readonly overwrite?: boolean }): void | Promise<void>;
  delete?(uri: UriLike, options?: { readonly recursive?: boolean }): void | Promise<void>;
  rename?(oldUri: UriLike, newUri: UriLike, options?: { readonly overwrite?: boolean }): void | Promise<void>;
  copy?(source: UriLike, destination: UriLike, options?: { readonly overwrite?: boolean }): void | Promise<void>;
}

export interface TextDocumentLike {
  readonly uri?: UriLike;
  readonly fileName?: string;
  readonly isDirty?: boolean;
}

export interface TextEditorLike {
  readonly document?: TextDocumentLike;
}

export interface ConfigurationChangeEvent {
  affectsConfiguration(section: string, scope?: unknown): boolean;
}

export interface WorkspaceFolder {
  readonly uri: { readonly fsPath: string };
  readonly name?: string;
}

export interface QuickPickItem {
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
}

export interface WorkspaceConfigurationInspection<T> {
  readonly key: string;
  readonly defaultValue?: T;
  readonly globalValue?: T;
  readonly workspaceValue?: T;
  readonly workspaceFolderValue?: T;
}

export interface WorkspaceConfiguration {
  get<T>(section: string, defaultValue?: T): T;
  inspect?<T>(section: string): WorkspaceConfigurationInspection<T> | undefined;
}

export interface VscodeApi {
  readonly window: {
    registerWebviewViewProvider(
      viewId: string,
      provider: WebviewViewProvider,
      options?: { readonly webviewOptions?: { readonly retainContextWhenHidden?: boolean } }
    ): Disposable;
    registerTreeDataProvider<T>(viewId: string, treeDataProvider: TreeDataProvider<T>): Disposable;
    createStatusBarItem(alignment?: StatusBarAlignmentValue, priority?: number): StatusBarItem;
    showInformationMessage(message: string, ...items: string[]): Promise<string | undefined>;
    showWarningMessage(message: string, ...items: string[]): Promise<string | undefined>;
    showQuickPick(
      items: readonly string[],
      options?: { readonly placeHolder?: string }
    ): Promise<string | undefined>;
    showQuickPick<T extends QuickPickItem>(
      items: readonly T[],
      options?: { readonly placeHolder?: string }
    ): Promise<T | undefined>;
    readonly activeTextEditor?: TextEditorLike;
    readonly visibleTextEditors?: readonly TextEditorLike[];
    showTextDocument?(
      document: TextDocumentLike,
      options?: { readonly preview?: boolean; readonly preserveFocus?: boolean }
    ): Promise<unknown>;
    onDidChangeActiveTextEditor?: Event<TextEditorLike | undefined>;
    onDidChangeVisibleTextEditors?: Event<readonly TextEditorLike[]>;
    createWebviewPanel?(
      viewType: string,
      title: string,
      showOptions?: WebviewPanelShowOptions
    ): WebviewPanelLike | undefined;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
    executeCommand(command: string, ...rest: unknown[]): Promise<unknown>;
  };
  readonly workspace?: {
    readonly isTrusted?: boolean;
    readonly workspaceFolders?: readonly WorkspaceFolder[];
    readonly onDidGrantWorkspaceTrust?: Event<void>;
    readonly onDidChangeConfiguration?: Event<ConfigurationChangeEvent>;
    getConfiguration(section?: string): WorkspaceConfiguration;
    registerFileSystemProvider?(
      scheme: string,
      provider: FileSystemProvider,
      options?: { readonly isCaseSensitive?: boolean; readonly label?: string }
    ): Disposable;
    openTextDocument?(target: UriLike | string): Promise<TextDocumentLike>;
  };
  readonly EventEmitter: new <T>() => EventEmitter<T>;
  readonly ThemeColor: new (id: string) => ThemeColor;
  readonly ThemeIcon: new (id: string, color?: ThemeColor) => ThemeIcon;
  readonly TreeItem: new (
    label: string,
    collapsibleState?: TreeItemCollapsibleStateValue
  ) => TreeItem;
  readonly TreeItemCollapsibleState?: typeof TreeItemCollapsibleState;
  readonly StatusBarAlignment?: typeof StatusBarAlignment;
  readonly Uri?: {
    readonly parse: (value: string) => UriLike;
    readonly file: (path: string) => UriLike;
  };
  readonly env?: {
    readonly appName?: string;
    readonly uriScheme?: string;
    readonly openExternal?: (uri: UriLike) => Promise<boolean> | boolean;
  };
}

/**
 * Resolves the VS Code Extension Host API, or returns the provided test override.
 */
export async function resolveVscodeApi(override?: VscodeApi): Promise<VscodeApi> {
  if (override) {
    return override;
  }

  const moduleId = "vscode";
  try {
    return (await import(moduleId)) as VscodeApi;
  } catch {
    const require = createRequire(import.meta.url);
    return require(moduleId) as VscodeApi;
  }
}
