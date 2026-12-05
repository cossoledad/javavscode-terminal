import * as vscode from 'vscode';
import { strict as assert } from 'assert';
import { extConstants } from '../constants';
import { execFileSync } from 'child_process';
import { createServer } from 'node:net';

let workspaceAnalysis: typeof import('../analysis/workspaceAnalysis')['workspaceAnalysis'];

export async function run(): Promise<void> {
    const extension = vscode.extensions.getExtension(extConstants.ORACLE_VSCODE_EXTENSION_ID);
    assert.ok(extension, 'Development extension is available');
    await extension.activate();
    const { globalState } = await import('../globalState');
    ({ workspaceAnalysis } = await import('../analysis/workspaceAnalysis'));
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([globalState.getClientPromise().client, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Initial LSP startup timeout')), 90000);
        })]);
    } finally { if (timer) { clearTimeout(timer); } }
    await vscode.commands.executeCommand('jdk.runtimeMonitor.focus');
    await vscode.commands.executeCommand('jdk.monitor.refresh');
    const oldPid = globalState.getNbProcessManager()?.getProcessId();
    assert.ok(oldPid, 'Server has a PID');
    if (process.platform !== 'win32') {
        // Freeze our isolated test server, including its launcher, to reproduce a hung LSP.
        process.kill(-oldPid, 'SIGSTOP');
    }
    await Promise.all([
        vscode.commands.executeCommand('jdk.monitor.restart'),
        vscode.commands.executeCommand('jdk.monitor.restart')
    ]);
    const newPid = globalState.getNbProcessManager()?.getProcessId();
    assert.ok(newPid && newPid !== oldPid, 'Restart replaces the hung server');
    assert.equal(globalState.getClientPromise().activationPending, false, 'Replacement LSP is ready');
    await vscode.commands.executeCommand('jdk.monitor.refresh');
    if (process.env.JAVA_ANALYSIS_SMOKE_PROJECT) {
        await exerciseAnalysis();
    }
    console.log(`Runtime smoke passed: server ${oldPid} replaced by ${newPid}; monitor commands registered.`);
}

async function exerciseAnalysis(): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(root);
    await waitForPhase('waiting');
    const waiting = await workspaceAnalysis.snapshot(true);
    assert.ok(waiting?.projects.length);
    assert.equal(waiting.status.opened, 0);

    const file = vscode.Uri.joinPath(root, 'src/main/java/com/example/demo/DemoApplication.java');
    const java = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(java);
    const first = await reanalyze();
    assert.ok(first?.status.roots);
    const offset = java.getText().indexOf('SpringApplication.run');
    assert.ok(offset >= 0);
    const definition = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeDefinitionProvider', file, java.positionAt(offset + 3));
    assert.ok(definition?.length, 'Spring Boot dependency resolves through the new index');
    if (process.env.JAVA_ANALYSIS_SMOKE_RUN === '1') {
        await runSpringBoot(vscode.workspace.workspaceFolders![0]);
    }

    const gitSwitch = (branch: string) => execFileSync('git', ['switch', '-q', branch], { cwd: root.fsPath });
    gitSwitch('analysis-b');
    await waitForPhase('stale');
    const newBranch = await reanalyze();
    assert.ok(newBranch?.projects.some(project => project.name === 'analysis-extra' && project.opened));
    assert.notEqual(first.status.id, newBranch.status.id);

    const extra = vscode.Uri.joinPath(root, 'analysis-extra/src/main/java/smoke/Extra.java');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(extra));
    await vscode.workspace.getConfiguration('jdk.analysis', root).update(
        'excludedProjects', ['analysis-extra'], vscode.ConfigurationTarget.Global);
    await waitForPhase('stale');
    const excluded = await reanalyze();
    assert.ok(excluded?.projects.some(project => project.name === 'analysis-extra' && project.excluded && !project.opened));
    assert.equal(excluded.status.opened, first.status.opened);
    assert.equal(excluded.status.roots, first.status.roots);
    const hints = await vscode.commands.executeCommand<vscode.InlayHint[]>('vscode.executeInlayHintProvider', extra,
        new vscode.Range(0, 0, 0, 15));
    assert.equal(hints?.length ?? 0, 0, 'Excluded Java documents do not request semantic inlay hints');

    gitSwitch('analysis-a');
    await waitForPhase('stale');
    const removed = await reanalyze();
    assert.ok(removed && !removed.projects.some(project => project.name === 'analysis-extra'));
    await vscode.commands.executeCommand('jdk.analysis.reanalyze');
    assert.ok(['starting', 'discovering', 'importing', 'indexing', 'diagnostics'].includes(workspaceAnalysis.phase ?? ''),
        'Fresh Spring Boot analysis is in progress: ' + workspaceAnalysis.summary());
    await vscode.commands.executeCommand('jdk.analysis.cancel');
    await waitForPhase('cancelled');
    const cancelled = await workspaceAnalysis.snapshot();
    assert.equal(cancelled?.status.opened, 0, 'Cancellation returns to discovery without opening projects');
    console.log(`Spring Boot analysis smoke passed: roots ${first.status.roots} → ${newBranch.status.roots} → ${excluded.status.roots}; switching branches replaced the analysis batch.`);
}

async function reanalyze() {
    await vscode.commands.executeCommand('jdk.analysis.reanalyze');
    await waitForPhase('ready');
    const snapshot = await workspaceAnalysis.snapshot(true);
    assert.ok(snapshot, 'Language server reports this analysis batch');
    return snapshot;
}

async function waitForPhase(expected: string): Promise<void> {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline && workspaceAnalysis.phase !== expected) {
        if (workspaceAnalysis.phase === 'failed' || workspaceAnalysis.phase === 'partial') {
            throw new Error(workspaceAnalysis.summary() + ' ' + workspaceAnalysis.detail());
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(workspaceAnalysis.phase, expected, workspaceAnalysis.detail());
}

async function runSpringBoot(folder: vscode.WorkspaceFolder): Promise<void> {
    const listener = createServer();
    const port = await new Promise<number>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', () => {
            const address = listener.address();
            if (address && typeof address !== 'string') {
                listener.close(() => resolve(address.port));
            }
        });
    });
    const started = await vscode.debug.startDebugging(folder, {
        type: 'jdk', request: 'launch', name: 'Spring Boot analysis smoke',
        mainClass: 'com.example.demo.DemoApplication', vmArgs: `-Dserver.port=${port}`
    });
    assert.ok(started, 'Spring Boot debug session started');
    const session = vscode.debug.activeDebugSession;
    try {
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
            const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }).catch(() => undefined);
            if (response?.ok) {
                assert.equal(await response.text(), 'Hello Spring Boot');
                console.log('Spring Boot debug launch served its HTTP endpoint.');
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        assert.fail('Spring Boot did not serve its HTTP endpoint after debug launch');
    } finally {
        await vscode.debug.stopDebugging(session);
    }
}
