import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';

/** Resolve through mise itself: handles inherited configuration and never trusts/installs tools. */
export async function resolveMiseJdk(cwd: string): Promise<string | null> {
    const candidates = [process.env.MISE_BIN, 'mise', path.join(os.homedir(), '.local', 'bin', 'mise')];
    for (const executable of candidates) {
        if (!executable) { continue; }
        try {
            const home = await new Promise<string>((resolve, reject) => {
                execFile(executable, ['where', 'java'], { cwd, timeout: 5000, maxBuffer: 65536 }, (error, stdout) => {
                    error ? reject(error) : resolve(stdout.trim());
                });
            });
            if (!path.isAbsolute(home)) { continue; }
            await fs.access(path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'));
            return home;
        } catch { /* Missing executable, untrusted config or uninstalled JDK: retain normal discovery. */ }
    }
    return null;
}
