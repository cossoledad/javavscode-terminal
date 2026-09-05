import { execFile } from 'child_process';
import { promises as fs } from 'fs';

export interface ProcessInfo {
    pid: number; ppid: number; cpu: number; memory: number; command: string;
    identity: string; elapsed: string; cpuTime?: number;
}

export function run(executable: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => execFile(executable, args,
        { timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => error ? reject(error) : resolve(stdout)));
}

export function parsePs(text: string): ProcessInfo[] {
    return text.split('\n').flatMap(line => {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
        return m ? [{ pid: +m[1], ppid: +m[2], cpu: +m[3], memory: +m[4] * 1024,
            elapsed: m[5], command: m[6], identity: m[1] }] : [];
    });
}

export function descendants(all: ProcessInfo[], roots: number[]): ProcessInfo[] {
    const included = new Set(roots);
    let changed = true;
    while (changed) {
        changed = false;
        for (const p of all) {
            if (included.has(p.ppid) && !included.has(p.pid)) { included.add(p.pid); changed = true; }
        }
    }
    return all.filter(p => included.has(p.pid));
}

export async function listProcesses(): Promise<ProcessInfo[]> {
    if (process.platform === 'win32') {
        const data = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,CommandLine,CreationDate,KernelModeTime,UserModeTime | ConvertTo-Json -Compress']);
        const parsed = JSON.parse(data);
        return (Array.isArray(parsed) ? parsed : [parsed]).map(p => ({
            pid: p.ProcessId, ppid: p.ParentProcessId, memory: Number(p.WorkingSetSize),
            cpu: NaN, command: p.CommandLine || '(command unavailable)', elapsed: String(p.CreationDate),
            identity: `${p.ProcessId}:${p.CreationDate}`,
            cpuTime: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 10000000
        }));
    }
    const all = parsePs(await run('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,etime=,args=']));
    if (process.platform === 'linux') {
        const ticks = await clockTicks();
        await Promise.all(all.map(async p => {
            try {
                const stat = await fs.readFile(`/proc/${p.pid}/stat`, 'utf8');
                const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                p.identity = `${p.pid}:${fields[19]}`;
                p.cpuTime = (+fields[11] + +fields[12]) / ticks;
            } catch { p.identity = ''; }
        }));
    }
    return all.filter(p => p.identity);
}

let ticksPromise: Promise<number> | undefined;
function clockTicks(): Promise<number> {
    return ticksPromise ||= run('getconf', ['CLK_TCK']).then(s => {
        const ticks = Number(s.trim());
        if (!(ticks > 0)) { throw new Error('Invalid CLK_TCK'); }
        return ticks;
    });
}

export class CpuSampler {
    private previous = new Map<string, { time: number; cpu: number }>();
    sample(processes: ProcessInfo[], time = performance.now()): void {
        const next = new Map<string, { time: number; cpu: number }>();
        for (const p of processes) {
            if (p.cpuTime === undefined) { continue; }
            const before = this.previous.get(p.identity);
            p.cpu = before && time > before.time ? Math.max(0, 100000 * (p.cpuTime - before.cpu) / (time - before.time)) : NaN;
            next.set(p.identity, { time, cpu: p.cpuTime });
        }
        this.previous = next;
    }
}

/** Linux socket ownership is resolved by inode, not by matching command names or ports. */
export async function listeningPorts(pid: number): Promise<string[]> {
    if (process.platform === 'linux') {
        const sockets = new Set<string>();
        const fds = await fs.readdir(`/proc/${pid}/fd`);
        await Promise.all(fds.map(async fd => {
            try {
                const target = await fs.readlink(`/proc/${pid}/fd/${fd}`);
                const match = target.match(/^socket:\[(\d+)\]$/);
                if (match) { sockets.add(match[1]); }
            } catch { /* Descriptor closed while sampling. */ }
        }));
        const ports = new Set<string>();
        for (const protocol of ['tcp', 'tcp6', 'udp', 'udp6']) {
            const data = await fs.readFile(`/proc/${pid}/net/${protocol}`, 'utf8');
            for (const line of data.split('\n').slice(1)) {
                const f = line.trim().split(/\s+/);
                if (sockets.has(f[9]) && (protocol.startsWith('udp') || f[3] === '0A')) {
                    ports.add(`${protocol.toUpperCase()} ${parseInt(f[1].split(':')[1], 16)}`);
                }
            }
        }
        return [...ports].sort();
    }
    if (process.platform === 'win32') {
        const data = await run('netstat.exe', ['-ano']);
        return data.split('\n').filter(l => new RegExp(`\\s${pid}\\s*$`).test(l))
            .filter(l => /LISTENING|UDP/.test(l)).map(l => l.trim());
    }
    try {
        const data = await run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn']);
        return data.split('\n').filter(l => l.startsWith('n')).map(l => l.slice(1));
    } catch (error: any) {
        if (error.code === 1) { return []; }
        throw error;
    }
}
