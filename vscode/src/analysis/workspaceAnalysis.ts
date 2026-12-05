import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { NbLanguageClient } from '../lsp/nbLanguageClient';
import { globalState } from '../globalState';
import { LOGGER } from '../logger';

export type AnalysisPhase = 'starting' | 'discovering' | 'waiting' | 'importing' | 'indexing'
    | 'diagnostics' | 'ready' | 'partial' | 'stale' | 'cancelled' | 'failed';

interface AnalysisStatus {
    id: string;
    phase: AnalysisPhase;
    discovered: number;
    opened: number;
    excluded: number;
    roots: number;
    currentProject?: string;
    problems: string[];
}

interface Candidate {
    uri: string;
    name: string;
    type: string;
    excluded: boolean;
    opened: boolean;
    binaryDependency: boolean;
}

interface AnalysisSnapshot {
    status: AnalysisStatus;
    projects: Candidate[];
    heapUsed: number;
    heapCommitted: number;
    heapMax: number;
}

interface AnalysisLaunch {
    id: string;
    manual: boolean;
    full: boolean;
    excluded: string[];
}

interface AnalysisRequest {
    manual: boolean;
    full: boolean;
    cancelled?: boolean;
}

interface GitRepository {
    rootUri: vscode.Uri;
    status(): Promise<void>;
    state: { HEAD?: { name?: string; commit?: string }; onDidChange: vscode.Event<void> };
}

interface GitAPI {
    repositories: GitRepository[];
    onDidOpenRepository: vscode.Event<GitRepository>;
    onDidCloseRepository: vscode.Event<GitRepository>;
}

const stateCommand = 'jdk.analysis.state';
const phases: Record<AnalysisPhase, string> = {
    starting: 'Starting analysis',
    discovering: 'Discovering projects',
    waiting: 'Waiting for project selection',
    importing: 'Importing projects and resolving dependencies',
    indexing: 'Indexing Java sources',
    diagnostics: 'Updating editor diagnostics',
    ready: 'Analysis ready',
    partial: 'Analysis partially ready',
    stale: 'Reanalysis needed',
    cancelled: 'Analysis cancelled',
    failed: 'Analysis failed'
};

const runnable = new Set<AnalysisPhase>(['starting', 'discovering', 'importing', 'indexing', 'diagnostics']);

export function isWithin(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function normalizeExclusion(value: string): string | undefined {
    const portable = value.trim().replace(/\\/g, '/');
    if (!portable || portable.startsWith('/') || /^[a-z]:/i.test(portable)) {
        return;
    }
    const normalized = path.posix.normalize(portable).replace(/\/$/, '');
    return normalized !== '..' && !normalized.startsWith('../') ? normalized : undefined;
}

function configuredExclusions(folder: vscode.WorkspaceFolder): string[] {
    const config = vscode.workspace.getConfiguration('jdk.analysis', folder.uri);
    return (config.get<string[]>('excludedProjects', []) ?? [])
        .map(normalizeExclusion).filter((entry): entry is string => entry !== undefined);
}

function settingsExclusions(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).flatMap(folder => configuredExclusions(folder)
        .map(entry => vscode.Uri.file(path.resolve(folder.uri.fsPath, entry)).toString()));
}

class WorkspaceAnalysis implements vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChange = this.changed.event;
    private status?: AnalysisStatus;
    private launch?: AnalysisLaunch;
    private client?: NbLanguageClient;
    private request?: AnalysisRequest;
    private context?: vscode.ExtensionContext;
    private bar?: vscode.StatusBarItem;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly repositories = new Map<GitRepository, vscode.Disposable>();
    private readonly retiredCaches = new Set<string>();
    private readonly createdCaches = new Set<string>();
    private cache?: string;
    private stale = false;
    private cancelled = false;
    private changingSettings = false;
    private restarting = false;
    private disposed = false;
    private projectChange?: NodeJS.Timeout;
    private readonly heads = new Map<string, string>();
    private batchHeads: string[] = [];

    register(context: vscode.ExtensionContext): void {
        this.context = context;
        this.bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
        context.subscriptions.push(this, this.bar);
        this.disposables.push(
            vscode.commands.registerCommand('jdk.analysis.manage', () => this.manage()),
            vscode.commands.registerCommand('jdk.analysis.reanalyze', () => this.restart({ manual: false, full: true })),
            vscode.commands.registerCommand('jdk.analysis.cancel', () => this.cancel()),
            vscode.commands.registerCommand('jdk.analysis.showStatus', () => this.showStatus()),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (!this.changingSettings && event.affectsConfiguration('jdk.analysis')) {
                    this.invalidate('Analysis settings changed');
                }
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.invalidate('Workspace folders changed'))
        );
        const buildFiles = vscode.workspace.createFileSystemWatcher(
            '**/{pom.xml,settings.gradle,settings.gradle.kts,build.gradle,build.gradle.kts,gradle.properties,libs.versions.toml}'
        );
        this.disposables.push(buildFiles, buildFiles.onDidCreate(uri => this.buildChanged(uri)),
            buildFiles.onDidChange(uri => this.buildChanged(uri)), buildFiles.onDidDelete(uri => this.buildChanged(uri)));
        void this.watchGit();
    }

    private buildChanged(uri: vscode.Uri): void {
        if (/[/\\](?:target|build|node_modules|\.gradle)[/\\]/.test(uri.fsPath) || !this.allowsUri(uri, false)) {
            return;
        }
        if (this.projectChange) {
            clearTimeout(this.projectChange);
        }
        this.projectChange = setTimeout(() => this.invalidate('A build descriptor changed'), 350);
    }

    private async watchGit(): Promise<void> {
        const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitAPI }>('vscode.git');
        if (!extension) {
            return;
        }
        try {
            const api = (await extension.activate()).getAPI(1);
            if (this.disposed) {
                return;
            }
            const open = (repo: GitRepository) => {
                if (this.repositories.has(repo)) {
                    return;
                }
                const root = repo.rootUri.fsPath;
                let previous = repo.state.HEAD;
                const record = () => {
                    const head = repo.state.HEAD;
                    const inWorkspace = vscode.workspace.workspaceFolders?.some(folder =>
                        isWithin(root, folder.uri.fsPath) || isWithin(folder.uri.fsPath, root));
                    if (inWorkspace && head) {
                        this.heads.set(root, [head.name, head.commit?.slice(0, 10)].filter(Boolean).join(' @ '));
                    }
                    if (inWorkspace && previous && head
                            && (previous.name !== head.name || !head.name && previous.commit !== head.commit)) {
                        this.invalidate('Git checkout changed');
                    }
                    previous = head;
                };
                this.repositories.set(repo, repo.state.onDidChange(record));
                record();
            };
            this.disposables.push(api.onDidOpenRepository(open), api.onDidCloseRepository(repo => {
                this.repositories.get(repo)?.dispose();
                this.repositories.delete(repo);
                this.heads.delete(repo.rootUri.fsPath);
            }));
            api.repositories.forEach(open);
        } catch (error) {
            LOGGER.log('Java analysis Git tracking unavailable: ' + String(error));
        }
    }

    async prepareLaunch(): Promise<{ options: AnalysisLaunch; cache?: string }> {
        if (this.projectChange) {
            clearTimeout(this.projectChange);
            this.projectChange = undefined;
        }
        const pending = this.request;
        this.request = undefined;
        const settings = vscode.workspace.getConfiguration('jdk.analysis');
        const id = randomUUID();
        const options = {
            id,
            manual: pending?.manual ?? (this.stale || settings.get<string>('startup', 'automatic') === 'manual'),
            full: pending?.full ?? false,
            excluded: settingsExclusions()
        };
        const storage = this.context?.storageUri;
        if (storage?.scheme === 'file') {
            const parent = path.join(storage.fsPath, 'analysis-cache');
            const previous = this.context?.workspaceState.get<string>('analysis.cache');
            if (previous && /^[a-f0-9-]{36}$/.test(previous)) {
                this.cache ??= path.join(parent, previous);
            }
            if (options.full) {
                if (this.cache && this.createdCaches.has(this.cache)) {
                    this.retiredCaches.add(this.cache);
                }
                this.cache = path.join(parent, id);
                await mkdir(this.cache, { recursive: true });
                this.createdCaches.add(this.cache);
                await this.context?.workspaceState.update('analysis.cache', id);
            } else if (this.cache) {
                await mkdir(this.cache, { recursive: true });
            }
        }
        this.stale = false;
        this.batchHeads = [...this.heads.values()].sort();
        this.cancelled = pending?.cancelled ?? false;
        this.launch = options;
        this.status = { id, phase: 'starting', discovered: 0, opened: 0, excluded: 0, roots: 0, problems: [] };
        this.changedStatus();
        return { options, cache: this.cache };
    }

    attach(client: NbLanguageClient, id: string): void {
        this.client = client;
        client.onNotification('nbcode/analysisStatus', (status: AnalysisStatus) => {
            if (this.launch?.id === id && status.id === id && this.client === client) {
                this.acceptStatus(status);
            }
        });
    }

    private acceptStatus(status: AnalysisStatus): void {
        if (this.stale) {
            return;
        }
        const phase = this.cancelled && status.phase === 'waiting' ? 'cancelled' : status.phase;
        this.status = { ...status, phase };
        this.changedStatus();
        if (phase === 'ready' || phase === 'partial') {
            this.batchHeads = [...this.heads.values()].sort();
        }
        if (phase === 'ready') {
            for (const retired of this.retiredCaches) {
                this.retiredCaches.delete(retired);
                this.createdCaches.delete(retired);
                void rm(retired, { recursive: true, force: true })
                    .catch(error => LOGGER.warn('Could not retire Java analysis cache: ' + String(error)));
            }
        }
    }

    async snapshot(includeProjects = false): Promise<AnalysisSnapshot | undefined> {
        const client = await globalState.getClientPromise().client;
        const cancellation = new vscode.CancellationTokenSource();
        const timer = setTimeout(() => cancellation.cancel(), 1500);
        let result: AnalysisSnapshot | null;
        try {
            result = await client.sendRequest<AnalysisSnapshot | null>('workspace/executeCommand', {
                command: stateCommand, arguments: [includeProjects]
            }, cancellation.token);
        } finally {
            clearTimeout(timer);
            cancellation.dispose();
        }
        if (client !== this.client || result?.status.id !== this.launch?.id) {
            return;
        }
        return result ?? undefined;
    }

    connected(id: string): void {
        if (this.launch?.id === id) {
            void this.snapshot().then(snapshot => {
                if (snapshot && this.status?.phase === 'starting') {
                    this.acceptStatus(snapshot.status);
                }
            }).catch(error => LOGGER.warn(String(error)));
        }
    }

    failed(error: unknown): void {
        if (this.status) {
            this.status = { ...this.status, phase: 'failed', problems: [String(error)] };
            this.changedStatus();
        }
    }

    allowsUri(uri: vscode.Uri, useActiveLaunch = true): boolean {
        const exclusions = useActiveLaunch ? this.launch?.excluded ?? [] : settingsExclusions();
        return uri.scheme !== 'file' || !exclusions.some(dir => isWithin(vscode.Uri.parse(dir).fsPath, uri.fsPath));
    }

    acceptsDiagnostics(id: string, uri: vscode.Uri): boolean {
        return id === this.launch?.id && this.acceptsRequests && this.allowsUri(uri);
    }

    get acceptsRequests(): boolean {
        return this.phase !== 'failed' && this.phase !== 'cancelled' && !this.stale && !this.launch?.manual;
    }

    get phase(): AnalysisPhase | undefined {
        return this.status?.phase;
    }

    summary(): string {
        const current = this.status;
        return current ? phases[current.phase] : phases.starting;
    }

    private changedStatus(): void {
        if (this.bar) {
            const busy = this.status && runnable.has(this.status.phase);
            this.bar.text = `$(${busy ? 'sync~spin' : this.stale ? 'warning' : 'symbol-class'}) Java: ${this.summary()}`;
            this.bar.command = 'jdk.analysis.showStatus';
            this.bar.tooltip = this.detail();
            this.bar.show();
        }
        this.changed.fire();
    }

    detail(): string {
        const state = this.status;
        const heads = this.stale ? [...this.heads.values()].sort() : this.batchHeads;
        return [
            state && `${state.discovered} discovered · ${state.opened} opened · ${state.excluded} excluded · ${state.roots} Java roots`,
            state?.currentProject,
            ...heads,
            ...(state?.problems ?? [])
        ].filter(Boolean).join('\n');
    }

    private invalidate(reason: string): void {
        if (this.stale || !this.status) {
            return;
        }
        this.stale = true;
        this.status = { ...this.status, phase: 'stale', problems: [reason] };
        this.client?.diagnostics?.clear();
        globalState.getTestAdapter()?.invalidateAnalysis();
        this.changedStatus();
    }

    private async confirmRestart(): Promise<boolean> {
        if (!vscode.debug.activeDebugSession) {
            return true;
        }
        return await vscode.window.showWarningMessage(
            'Changing Java analysis restarts the language server and may end active Run or Debug sessions.',
            { modal: true }, 'Continue') === 'Continue';
    }

    private async restart(request: AnalysisRequest, confirmed = false): Promise<void> {
        if (this.restarting || !confirmed && !(await this.confirmRestart()) || this.restarting) {
            return;
        }
        this.restarting = true;
        try {
            await Promise.allSettled([...this.repositories.keys()].filter(repo =>
                vscode.workspace.workspaceFolders?.some(folder => isWithin(repo.rootUri.fsPath, folder.uri.fsPath)
                    || isWithin(folder.uri.fsPath, repo.rootUri.fsPath))).map(repo => repo.status()));
            this.request = request;
            this.invalidate(request.cancelled ? 'Analysis cancelled' : 'Starting a new analysis');
            await globalState.getClientPromise().restartExtension(globalState.getNbProcessManager(), false);
        } catch (error) {
            this.request = undefined;
            this.failed(error);
            void vscode.window.showErrorMessage('Java analysis: ' + String(error));
        } finally {
            this.restarting = false;
        }
    }

    private async cancel(): Promise<void> {
        if (this.status && runnable.has(this.status.phase)) {
            await this.restart({ manual: true, full: false, cancelled: true });
        }
    }

    private async showStatus(): Promise<void> {
        const choices: (vscode.QuickPickItem & { action: () => Promise<void> })[] = [
            { label: 'Manage Analysis Projects', action: () => this.manage() },
            { label: 'Reanalyze Java Workspace', action: () => this.restart({ manual: false, full: true }) }
        ];
        if (this.status && runnable.has(this.status.phase)) {
            choices.push({ label: 'Cancel Analysis', action: () => this.cancel() });
        }
        const choice = await vscode.window.showQuickPick(choices, {
            title: this.summary(),
            placeHolder: this.detail().replace(/\n/g, ' · '),
            ignoreFocusOut: true
        });
        if (choice) {
            await choice.action();
        }
    }

    private async manage(): Promise<void> {
        const snapshot = await this.snapshot(true).catch(error => {
            void vscode.window.showWarningMessage('Could not list Java projects: ' + String(error));
            return undefined;
        });
        if (!snapshot) {
            return;
        }
        const items = snapshot.projects.flatMap(project => {
            const uri = vscode.Uri.parse(project.uri);
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            const relative = folder ? path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/') || '.' : '';
            if (!folder || !relative) {
                return [];
            }
            return [{
                label: project.name, description: `${folder.name}/${relative}`,
                detail: project.binaryDependency ? 'Binary dependency' : project.opened ? 'Opened' :
                    project.excluded ? 'Excluded' : project.type || 'Discovered',
                picked: configuredExclusions(folder).includes(relative), folder, relative
            }];
        });
        if (!items.length) {
            void vscode.window.showInformationMessage('No Java projects have been discovered in this workspace yet.');
            return;
        }
        const selection = await vscode.window.showQuickPick(items, {
            canPickMany: true, title: 'Exclude Java projects from analysis',
            placeHolder: 'Selected project folders and their contents will be excluded'
        });
        if (!selection || !(await this.confirmRestart())) {
            return;
        }
        this.changingSettings = true;
        try {
            for (const folder of vscode.workspace.workspaceFolders ?? []) {
                const visible = items.filter(item => item.folder.uri.toString() === folder.uri.toString());
                if (!visible.length) {
                    continue;
                }
                const old = configuredExclusions(folder);
                const selected = selection.filter(item => item.folder.uri.toString() === folder.uri.toString()).map(item => item.relative);
                const next = [...new Set([...old.filter(entry => !visible.some(item => item.relative === entry)), ...selected])].sort();
                if (JSON.stringify([...old].sort()) !== JSON.stringify(next)) {
                    const target = vscode.workspace.workspaceFile || (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ?
                        vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
                    await vscode.workspace.getConfiguration('jdk.analysis', folder.uri).update('excludedProjects', next, target);
                }
            }
            await this.restart({ manual: false, full: true }, true);
        } catch (error) {
            void vscode.window.showErrorMessage('Could not apply Java project selection: ' + String(error));
        } finally {
            this.changingSettings = false;
        }
    }

    dispose(): void {
        this.disposed = true;
        if (this.projectChange) {
            clearTimeout(this.projectChange);
        }
        this.disposables.forEach(disposable => disposable.dispose());
        this.repositories.forEach(disposable => disposable.dispose());
        this.changed.dispose();
    }
}

export const workspaceAnalysis = new WorkspaceAnalysis();
