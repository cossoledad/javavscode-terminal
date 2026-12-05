import { workspaceAnalysis } from '../analysis/workspaceAnalysis';
import * as vscode from 'vscode';
import { globalState } from '../globalState';
import { LOGGER } from '../logger';
import { extConstants } from '../constants';
import { CpuSampler, descendants, listProcesses, listeningPorts, ProcessInfo } from './processes';

class Item extends vscode.TreeItem {
    constructor(label: string, public children: Item[] = [], id?: string) {
        super(label, children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.id = id;
    }
}


export function registerMonitor(context: vscode.ExtensionContext): void {
    const changed = new vscode.EventEmitter<void>();
    let items: Item[] = [new Item('Waiting for process sample…')];
    let busy = false;
    let disposed = false;
    let restarting = false;
    const roots = new Map<string, Map<number, string | undefined>>();
    const known = new Map<number, string>();
    const cpuSampler = new CpuSampler();
    const cpuLabel = process.platform === 'darwin' ? 'CPU (OS average)' : 'CPU (sample interval, one core = 100%)';
    const view = vscode.window.createTreeView<Item>('jdk.runtimeMonitor', {
        treeDataProvider: { onDidChangeTreeData: changed.event, getTreeItem: i => i, getChildren: i => i ? i.children : [analysisItem(), ...items] }
    });

    let heap = '';
    let heapRequest: Promise<void> | undefined;
    const analysisItem = () => {
        const item = new Item(workspaceAnalysis.summary(), [], 'analysis');
        item.tooltip = [workspaceAnalysis.detail(), heap].filter(Boolean).join('\n');
        item.command = { command: 'jdk.analysis.showStatus', title: 'Java Analysis Status' };
        item.description = heap;
        return item;
    };
    context.subscriptions.push(workspaceAnalysis.onDidChange(() => { heap = ''; changed.fire(); }));

    const processItem = async (p: ProcessInfo): Promise<Item> => {
        let ports: string;
        try { ports = (await listeningPorts(p.pid)).join(', ') || 'None'; }
        catch { ports = 'Unavailable (permissions or process exited)'; }
        const item = new Item(`PID ${p.pid}`, [
            new Item(`Parent PID: ${p.ppid}`),
            new Item(`${cpuLabel}: ${Number.isFinite(p.cpu) ? p.cpu.toFixed(1) + '%' : 'Waiting for next sample'}`),
            new Item(`Resident memory: ${(p.memory / 1048576).toFixed(1)} MiB`),
            new Item(`Elapsed / created: ${p.elapsed}`),
            new Item(`Listening / bound ports: ${ports}`),
            new Item(`Command: ${p.command}`)
        ], `process:${p.identity}`);
        item.description = `${(p.memory / 1048576).toFixed(0)} MiB · ${p.command}`;
        item.tooltip = p.command;
        item.iconPath = new vscode.ThemeIcon('vm');
        return item;
    };

    const refresh = async () => {
        if (busy || disposed) { return; }
        busy = true;
        try {
            const all = await listProcesses();
            if (!heapRequest && workspaceAnalysis.phase && workspaceAnalysis.phase !== 'starting' &&
                !globalState.getClientPromise().activationPending) {
                // Keep OS metrics responsive when the language server cannot answer.
                heapRequest = workspaceAnalysis.snapshot().then(snapshot => {
                    if (snapshot && !disposed) {
                        const toMiB = (bytes: number) => (bytes / 1048576).toFixed(0);
                        heap = `Heap ${toMiB(snapshot.heapUsed)} / ${toMiB(snapshot.heapMax)} MiB`;
                        changed.fire();
                    }
                }).catch(() => {}).finally(() => { heapRequest = undefined; });
            }
            cpuSampler.sample(all);
            const serverPid = globalState.getNbProcessManager()?.getProcessId();
            // Remember identity so reparented applications remain visible without adopting reused PIDs.
            for (const [pid, identity] of known) {
                if (!all.some(p => p.pid === pid && p.identity === identity)) { known.delete(pid); }
            }
            const tracked: number[] = [];
            for (const pids of roots.values()) {
                for (const [pid, identity] of pids) {
                    const p = all.find(p => p.pid === pid);
                    if (!p || (identity && identity !== p.identity)) { pids.delete(pid); }
                    else { pids.set(pid, p.identity); tracked.push(pid); }
                }
            }
            const owned = descendants(all, [...tracked, ...known.keys(), ...(serverPid ? [serverPid] : [])]);
            for (const p of owned) { if (p.pid !== serverPid) { known.set(p.pid, p.identity); } }
            const serverProcesses = descendants(all, serverPid ? [serverPid] : []).filter(p =>
                p.pid === serverPid || p.command.includes('--start-java-language-server'));
            const serverIds = new Set(serverProcesses.map(p => p.pid));
            const serverItems = serverProcesses.length ? await Promise.all(serverProcesses.map(processItem)) : [new Item('Server not running / starting')];
            const applications = await Promise.all(owned.filter(p => !serverIds.has(p.pid)).map(processItem));
            if (disposed) { return; }
            items = [new Item(restarting ? 'Language server — restarting…' : globalState.getClientPromise().activationPending ? 'Language server — starting…' : 'Language server', serverItems, 'server'),
                new Item(`Run / Debug processes (${applications.length})`, applications.length ? applications : [new Item('No local processes detected')], 'applications')];
            items.forEach(item => { item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded; });
            view.message = `${cpuLabel} · memory: RSS · refresh: 3 s`;
        } catch (error) {
            items = [new Item(`Process sampling unavailable: ${String(error)}`)];
        } finally {
            busy = false;
            if (!disposed) { changed.fire(); }
        }
    };

    context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory(extConstants.COMMAND_PREFIX, {
        createDebugAdapterTracker(session) {
            const pids = new Map<number, string | undefined>();
            roots.set(session.id, pids);
            const record = (pid: unknown) => { if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !pids.has(pid)) { pids.set(pid, undefined); } };
            return {
                onDidSendMessage(message: any) {
                    if (message.type === 'event' && message.event === 'process' && message.body?.isLocalProcess !== false) {
                        record(message.body?.systemProcessId);
                    }
                },
                onWillReceiveMessage(message: any) {
                    if (message.type === 'response' && message.command === 'runInTerminal' && message.success) {
                        record(message.body?.processId); record(message.body?.shellProcessId);
                    }
                }
            };
        }
    }));
    context.subscriptions.push(vscode.debug.onDidTerminateDebugSession(s => roots.delete(s.id)));
    context.subscriptions.push(vscode.commands.registerCommand('jdk.monitor.refresh', refresh));
    context.subscriptions.push(vscode.commands.registerCommand('jdk.monitor.logs', () => LOGGER.showOutputChannelUI(true)));
    context.subscriptions.push(vscode.commands.registerCommand('jdk.monitor.restart', async () => {
        if (restarting) { return; }
        restarting = true;
        view.message = 'Restarting language server and its process group; managed applications may stop…';
        try {
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Restarting Java language server' },
                () => globalState.getClientPromise().restartExtension(globalState.getNbProcessManager(), true));
        } catch (error) { void vscode.window.showErrorMessage(`Java restart failed: ${String(error)}`); }
        finally { restarting = false; void refresh(); }
    }));
    const timer = setInterval(() => { if (view.visible) { void refresh(); } }, 3000);
    context.subscriptions.push(view, changed, view.onDidChangeVisibility(e => { if (e.visible) { void refresh(); } }),
        new vscode.Disposable(() => { disposed = true; clearInterval(timer); }));
    void refresh();
}
