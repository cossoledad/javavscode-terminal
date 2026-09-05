import { runTests } from '@vscode/test-electron';
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';

async function main(): Promise<void> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'java-runtime-smoke-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    console.log(`Isolated smoke workspace and VS Code data: ${root}`);
    await runTests({
        extensionDevelopmentPath: path.resolve(__dirname, '../..'),
        extensionTestsPath: path.join(__dirname, 'runtimeSmoke'),
        launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--no-sandbox',
            '--user-data-dir', path.join(root, 'user'), '--extensions-dir', path.join(root, 'extensions'), workspace]
    });
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
