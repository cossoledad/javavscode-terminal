import { describe, it, afterEach } from 'mocha';
import { strict as assert } from 'assert';
import * as sinon from 'sinon';
import * as cp from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { resolveMiseJdk } from '../../../configurations/miseJdk';

describe('mise JDK discovery', () => {
    afterEach(() => sinon.restore());
    it('asks mise in the project directory and validates a full JDK', async () => {
        const home = path.resolve('/example/jdk');
        const execute = sinon.stub(cp, 'execFile').callsFake(((file: string, args: string[], options: any, cb: Function) => {
            assert.deepEqual(args, ['where', 'java']);
            assert.equal(options.cwd, '/project');
            assert.equal(options.timeout, 5000);
            assert.equal(options.shell, undefined);
            cb(null, home + '\n');
        }) as any);
        const access = sinon.stub(fs, 'access').resolves();
        assert.equal(await resolveMiseJdk('/project'), home);
        assert.equal(execute.callCount, 1);
        assert.ok(access.calledWith(path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')));
    });
    it('falls back when mise is missing, untrusted or its selected Java is not installed', async () => {
        sinon.stub(cp, 'execFile').callsFake(((_f: string, _a: string[], _o: any, cb: Function) => cb(new Error('not trusted'))) as any);
        assert.equal(await resolveMiseJdk('/project'), null);
    });
    it('rejects a Java runtime without javac', async () => {
        sinon.stub(cp, 'execFile').callsFake(((_f: string, _a: string[], _o: any, cb: Function) => cb(null, path.resolve('/jre'))) as any);
        sinon.stub(fs, 'access').rejects(new Error('missing javac'));
        assert.equal(await resolveMiseJdk('/project'), null);
    });
});
