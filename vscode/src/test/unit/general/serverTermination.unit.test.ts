import { describe, it } from 'mocha';
import { strict as assert } from 'assert';
import { NbProcessManager } from '../../../lsp/nbProcessManager';

describe('Language server process termination', () => {
    it('forces a process that ignores SIGTERM to exit without killing the extension host', async function () {
        if (process.platform === 'win32') { this.skip(); }
        this.timeout(10000);
        const manager = new NbProcessManager(process.cwd(), process.execPath,
            ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)']);
        manager.startProcess();
        const child = manager.getProcess()!;
        try {
            await new Promise<void>((resolve, reject) => {
                child.stdout!.once('data', () => resolve()); child.once('error', reject);
            });
            await manager.killProcess(false);
            assert.equal(child.signalCode, 'SIGKILL');
            assert.equal(manager.getProcess(), null);
            process.kill(process.pid, 0);
            await manager.killProcess(false);
        } finally { if (child.pid && child.signalCode === null) { child.kill('SIGKILL'); } }
    });
});
