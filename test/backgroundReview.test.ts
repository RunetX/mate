import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { BackgroundReviewDeps, BackgroundReviewService } from '../src/analysis/backgroundReview';
import { LocalHistoryStore } from '../src/tools/localHistoryTools';
import { selectRoot } from '../src/project/active';

const host = vi.hoisted(() => {
  const listeners = new Map<string, (data: unknown) => void>();
  const listen = (name: string) => (fn: (data: unknown) => void) => {
    listeners.set(name, fn);
    return { dispose: () => listeners.delete(name) };
  };
  return {
    listen, fire: (name: string, data?: unknown) => listeners.get(name)!(data),
    folders: [] as { uri: { fsPath: string } }[], mode: 'onSave',
    notice: vi.fn(), warning: vi.fn(), error: vi.fn(),
  };
});
vi.mock('../src/analysis/reviewRules', () => ({ loadReviewRules: async () => 'Правила теста' }));
vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 1 },
  workspace: {
    isTrusted: true, workspaceFolders: host.folders, textDocuments: [],
    getWorkspaceFolder: (uri: vscode.Uri) => host.folders.find(f => uri.fsPath.startsWith(f.uri.fsPath + path.sep)),
    getConfiguration: () => ({ get: (name: string, fallback: unknown) =>
      name === 'backgroundReview.mode' ? host.mode : fallback }),
    onDidOpenTextDocument: host.listen('open'), onDidSaveTextDocument: host.listen('save'),
    onDidCloseTextDocument: host.listen('close'), onDidChangeTextDocument: host.listen('change'),
    onDidDeleteFiles: host.listen('delete'), onDidRenameFiles: host.listen('rename'),
    onDidChangeWorkspaceFolders: host.listen('folders'),
    createFileSystemWatcher: () => ({ onDidDelete: host.listen('externalDelete'), dispose() {} }),
  },
  window: {
    showInformationMessage: host.notice, showWarningMessage: host.warning, showErrorMessage: host.error,
    withProgress: (_: unknown, fn: (progress: unknown, token: unknown) => void) =>
      fn({}, { onCancellationRequested: host.listen('cancel') }),
  },
}));

const root = path.resolve('sample');
function open(file = 'src/Module.bsl', dir = root) {
  const doc = {
    uri: { scheme: 'file', fsPath: path.join(dir, file) },
    text: 'v0', isDirty: false, getText() { return this.text; },
  };
  host.fire('open', doc);
  return doc;
}
function edit(doc: ReturnType<typeof open>, text: string) {
  doc.isDirty = true;
  doc.text = text;
  host.fire('change', { document: doc, contentChanges: [{ text }] });
}
function save(doc: ReturnType<typeof open>, text?: string) {
  if (text !== undefined) edit(doc, text);
  doc.isDirty = false;
  host.fire('save', doc);
}
const advance = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);
let service: BackgroundReviewService;
let history: LocalHistoryStore;
const run = vi.fn();
const auth = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  host.mode = 'onSave';
  host.folders.push({ uri: { fsPath: root } });
  history = new LocalHistoryStore(3);
  auth.mockResolvedValue(true);
  run.mockResolvedValue('OK');
  service = new BackgroundReviewService({
    localHistory: history, aiMarkers: { getMarkers: () => [] },
    tokenManager: { profile: { tools: true }, hasToken: auth },
    skillRegistry: { getSkill: async () => ({ name: 'background-code-analysis' }) },
    skillRunner: { runHeadless: run },
  } as unknown as BackgroundReviewDeps);
});
afterEach(() => {
  service.dispose();
  host.folders.length = 0;
  selectRoot();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('Ревью по локальной истории', () => {
  it('сохраняет общую базу серии даже за пределами окна истории и не повторяет запрос без изменений', async () => {
    const doc = open();
    const initial = history.getRevision(doc.uri.fsPath)!;
    for (let i = 1; i <= 8; i++) {
      save(doc, 'v' + i);
      await advance(200);
    }
    expect(run).not.toHaveBeenCalled();
    await advance(800);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toMatchObject({
      relative_file_path: 'src/Module.bsl', from_revision_id: initial.id, user_rules: 'Правила теста',
    });
    expect(history.getRevision(doc.uri.fsPath, initial.id)).toEqual(initial);
    expect(history.getRevisions(doc.uri.fsPath)).toHaveLength(3);
    save(doc);
    save(doc, 'v9');
    save(doc, 'v8');
    await advance();
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('прерывает старый запрос при вводе и не теряет новое сохранение при запоздалом ответе', async () => {
    const doc = open('Test.os');
    const initial = history.getRevision(doc.uri.fsPath)!;
    let release!: () => void;
    run.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    save(doc, 'v1');
    await advance();
    const signal: AbortSignal = run.mock.calls[0][2];
    expect(signal.aborted).toBe(false);
    edit(doc, 'v2');
    expect(signal.aborted).toBe(true);
    await advance();
    expect(run).toHaveBeenCalledTimes(1);
    save(doc);
    release();
    await advance();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1].from_revision_id).toBe(initial.id);
    expect(host.error).not.toHaveBeenCalled();
  });

  it.each(['close', 'delete', 'externalDelete', 'rename', 'folders', 'settings', 'cancel'])(
    'очищает отложенную и активную проверку при событии %s', async event => {
      const doc = open();
      const interrupt = () => {
        if (event === 'settings') host.mode = 'disabled';
        else if (event === 'cancel') service.cancelPending();
        else if (event === 'delete') host.fire('delete', { files: [{ fsPath: path.join(root, 'src') }] });
        else if (event === 'rename') host.fire('rename', { files: [{ oldUri: doc.uri }] });
        else if (event === 'externalDelete') host.fire(event, doc.uri);
        else host.fire(event, doc);
      };
      save(doc, 'v1');
      interrupt();
      await advance();
      expect(run).not.toHaveBeenCalled();
      if (event === 'settings') return;
      run.mockReturnValueOnce(new Promise<void>(() => {}));
      save(doc, 'v2');
      await advance();
      const signal: AbortSignal = run.mock.calls[0][2];
      interrupt();
      expect(signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('не отправляет файлы другой папки и отменяет проверку до получения ключа', async () => {
    const other = path.resolve('other');
    host.folders.push({ uri: { fsPath: other } });
    selectRoot(root);
    save(open('A.bsl', other), 'v1');
    save(open('A.bsl', path.resolve('not-in-workspace')), 'v1');
    await advance();
    expect(auth).not.toHaveBeenCalled();
    let release!: (value: boolean) => void;
    auth.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    save(open(), 'v1');
    await advance();
    service.cancelPending();
    release(true);
    await advance();
    expect(run).not.toHaveBeenCalled();
  });

  it('выполняет Сохранить всё последовательно и убирает из очереди закрытые файлы', async () => {
    let release!: () => void;
    run.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const docs = ['a', 'b', 'c'].map(name => open(name + '.bsl'));
    docs.forEach(doc => save(doc, 'v1'));
    await advance();
    expect(run).toHaveBeenCalledTimes(1);
    host.fire('close', docs[1]);
    await service.reviewDocument(open('manual.bsl') as unknown as vscode.TextDocument);
    release();
    await advance();
    expect(run.mock.calls.map(([, vars]) => vars.relative_file_path)).toEqual(['a.bsl', 'manual.bsl', 'c.bsl']);
  });

  it('ограничивает количество состояний и время жизни незавершённых запросов', async () => {
    for (let i = 0; i <= 64; i++) save(open(`${i}.bsl`), 'v1');
    await advance();
    expect(run).toHaveBeenCalledTimes(64);
    expect(run.mock.calls.some(([, vars]) => vars.relative_file_path === '0.bsl')).toBe(false);
    run.mockReturnValueOnce(new Promise<void>(() => {}));
    save(open('last.bsl'), 'v1');
    await advance();
    const signal = run.mock.calls[64][2];
    expect(signal.aborted).toBe(false);
    await advance(30 * 60_000);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    save(open('after.bsl'), 'v1');
    await advance();
    expect(run.mock.calls.at(-1)?.[1].relative_file_path).toBe('after.bsl');
  });

  it('ручная проверка несохранённого модуля использует последнее сохранение, отключённая не запускается', async () => {
    host.mode = 'manual';
    const doc = open();
    save(doc, 'v1');
    edit(doc, 'v2');
    await service.reviewDocument(doc as unknown as vscode.TextDocument);
    expect(run.mock.calls[0][1].from_revision_id).toBe('latest');
    expect(host.notice).toHaveBeenCalledOnce();
    host.mode = 'disabled';
    await service.reviewDocument(doc as unknown as vscode.TextDocument);
    expect(run).toHaveBeenCalledTimes(1);
    expect(host.warning).toHaveBeenCalledOnce();
  });
});
