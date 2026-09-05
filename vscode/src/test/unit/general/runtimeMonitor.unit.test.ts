import { strict as assert } from 'assert';
import { describe, it } from 'mocha';
import { createServer } from 'net';
import { CpuSampler, descendants, listProcesses, listeningPorts, parsePs } from '../../../monitor/processes';

describe('Java runtime process monitoring', () => {
    it('parses commands with spaces and includes only transitive descendants', () => {
        const all = parsePs('10 1 1.2 1024 01:02 java language server\n11 10 5.5 2048 00:10 mvn spring-boot:run\n12 11 0.0 100 00:01 java application\n13 1 0.1 400 00:01 java unrelated');
        assert.deepEqual(descendants(all, [10]).map(p => p.pid), [10, 11, 12]);
        assert.equal(all[0].memory, 1048576);
        assert.equal(all[1].command, 'mvn spring-boot:run');
    });

    it('samples CPU deltas and resets on PID reuse', () => {
        const sampler = new CpuSampler();
        const p = parsePs('10 1 0.0 1024 00:01 java')[0];
        p.cpuTime = 1;
        sampler.sample([p], 1000);
        assert.ok(Number.isNaN(p.cpu));
        p.cpuTime = 2.5;
        sampler.sample([p], 2000);
        assert.equal(p.cpu, 150);
        p.identity = '10:new-start';
        sampler.sample([p], 3000);
        assert.ok(Number.isNaN(p.cpu));
    });

    it('finds a real local listening socket owned by this PID', async function () {
        if (process.platform !== 'linux') { this.skip(); }
        const server = createServer();
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const port = (server.address() as import('net').AddressInfo).port;
            assert.ok((await listeningPorts(process.pid)).includes(`TCP ${port}`));
            assert.ok((await listProcesses()).some(p => p.pid === process.pid && p.identity.startsWith(`${process.pid}:`)));
        } finally { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
    });
});
