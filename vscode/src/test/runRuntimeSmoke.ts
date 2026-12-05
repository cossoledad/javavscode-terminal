import { runTests } from '@vscode/test-electron';
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';
import { execFileSync } from 'child_process';

async function main(): Promise<void> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'java-runtime-smoke-'));
    const workspace = path.join(root, 'workspace');
    const sample = process.env.JAVA_ANALYSIS_SMOKE_PROJECT;
    if (sample) {
        await fs.cp(path.resolve(sample), workspace, {
            recursive: true, filter: source => !['.git', '.vscode', 'target'].includes(path.basename(source))
        });
        const git = (...args: string[]) => execFileSync('git', [
            '-c', 'user.name=Java smoke', '-c', 'user.email=java-smoke@example.invalid', '-c', 'commit.gpgsign=false', ...args
        ], { cwd: workspace, stdio: 'pipe' });
        git('init', '-q', '--initial-branch=analysis-a');
        git('add', '.');
        git('commit', '-qm', 'Spring Boot fixture');
        git('switch', '-qc', 'analysis-b');
        const module = path.join(workspace, 'analysis-extra');
        await fs.mkdir(path.join(module, 'src/main/java/smoke'), { recursive: true });
        await fs.writeFile(path.join(module, 'pom.xml'),
            '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>' +
            '<groupId>smoke</groupId><artifactId>analysis-extra</artifactId><version>1</version>' +
            '<properties><maven.compiler.release>21</maven.compiler.release></properties></project>');
        await fs.writeFile(path.join(module, 'src/main/java/smoke/Extra.java'), 'package smoke; public class Extra {}\n');
        git('add', 'analysis-extra');
        git('commit', '-qm', 'Add a Java project');
        git('switch', '-q', 'analysis-a');
        await fs.mkdir(path.join(root, 'user', 'User'), { recursive: true });
        await fs.writeFile(path.join(root, 'user', 'User', 'settings.json'), JSON.stringify({
            'jdk.analysis.startup': 'manual'
        }));
    } else {
        await fs.mkdir(workspace);
    }
    console.log(`Isolated smoke workspace and VS Code data: ${root}`);
    const development = path.resolve(__dirname, '../..');
    const extension = process.env.JAVA_EXTENSION_SMOKE_PATH ?? development;
    await runTests({
        vscodeExecutablePath: process.env.JAVA_EXTENSION_VSCODE_PATH,
        extensionDevelopmentPath: extension,
        extensionTestsPath: path.join(extension, 'out/test/runtimeSmoke'),
        launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--no-sandbox',
            '--user-data-dir', path.join(root, 'user'), '--extensions-dir', path.join(root, 'extensions'), workspace]
    });
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
