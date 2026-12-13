import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { prepareExtensionDevelopmentPaths } from './supervisor';

suite('Supervisor test host', () => {
    let root: string;
    let install: sinon.SinonStub;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor test '));
        fs.writeFileSync(path.join(root, 'package.json'), '{}');
        const env: NodeJS.ProcessEnv = { ...process.env, CODE_SUPERVISOR_PATH: root };
        delete env.CODE_SUPERVISOR_VSIX;
        sinon.replace(process, 'env', env);
        install = sinon.stub(require('cross-spawn'), 'sync').returns({ status: 0 });
    });

    teardown(() => {
        sinon.restore();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('loads local sources for development without running the installer', () => {
        assert.deepStrictEqual(prepareExtensionDevelopmentPaths('code', 'python'), ['python', root]);
        sinon.assert.notCalled(install);
    });

    test('installs the packaged dependency into the isolated profile and only develops Python', () => {
        const vsix = path.join(root, 'supervisor.vsix');
        fs.writeFileSync(vsix, '');
        process.env.CODE_SUPERVISOR_VSIX = vsix;
        process.env.VSCODE_IPC_HOOK_CLI = 'remote-cli';

        assert.deepStrictEqual(prepareExtensionDevelopmentPaths('code', 'python'), ['python']);
        sinon.assert.calledOnce(install);
        const [, args, options] = install.firstCall.args;
        assert.ok(args.some((arg: string) => arg.startsWith('--extensions-dir=')));
        assert.ok(args.some((arg: string) => arg.startsWith('--user-data-dir=')));
        assert.deepStrictEqual(args.slice(-3), ['--install-extension', vsix, '--force']);
        assert.strictEqual(options.env.VSCODE_IPC_HOOK_CLI, undefined);
    });

    test('retries a Linux CLI abort once and requires a successful exit', () => {
        sinon.stub(process, 'platform').value('linux');
        const vsix = path.join(root, 'supervisor.vsix');
        fs.writeFileSync(vsix, '');
        process.env.CODE_SUPERVISOR_VSIX = vsix;
        install.onFirstCall().returns({ status: 134 });
        assert.deepStrictEqual(prepareExtensionDevelopmentPaths('code', 'python'), ['python']);
        sinon.assert.calledTwice(install);
        assert.deepStrictEqual(install.firstCall.args, install.secondCall.args);

        install.reset();
        install.returns({ status: null, signal: 'SIGABRT' });
        assert.throws(() => prepareExtensionDevelopmentPaths('code'), /SIGABRT/);
        sinon.assert.calledTwice(install);
    });

    test('fails on a missing or rejected package even when local sources exist', () => {
        const vsix = path.join(root, 'supervisor.vsix');
        process.env.CODE_SUPERVISOR_VSIX = vsix;
        assert.throws(() => prepareExtensionDevelopmentPaths('code'), /VSIX not found/);
        sinon.assert.notCalled(install);

        fs.writeFileSync(vsix, '');
        install.returns({ status: 1 });
        assert.throws(() => prepareExtensionDevelopmentPaths('code'), /Failed to install/);
        sinon.assert.calledOnce(install);
    });
});
