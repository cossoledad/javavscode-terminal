import * as vscode from 'vscode';
import { strict as assert } from 'assert';
import { globalState } from '../globalState';
import { extConstants } from '../constants';

export async function run(): Promise<void> {
    const extension = vscode.extensions.getExtension(extConstants.ORACLE_VSCODE_EXTENSION_ID);
    assert.ok(extension, 'Development extension is available');
    await extension.activate();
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
    console.log(`Runtime smoke passed: server ${oldPid} replaced by ${newPid}; monitor commands registered.`);
}
