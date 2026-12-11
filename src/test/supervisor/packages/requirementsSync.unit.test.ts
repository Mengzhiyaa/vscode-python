// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { deepEqual, mock, instance, when } from 'ts-mockito';
import * as vscode from 'vscode';
import { editRequirements, runWithRequirementsSync } from '../../../client/supervisor/packages/requirementsSync';
import { createDeferred } from '../../../client/common/utils/async';
import { MockOutputChannel } from '../../mockClasses';
import { mockedVSCodeNamespaces } from '../../vscode-mock';

suite('Python Supervisor - Requirements sync', () => {
    test('keeps pins, comments, and CRLF when appending a verified package', () => {
        const original = '# comment\r\nmy_pkg==1.2\r\n';
        assert.strictEqual(
            editRequirements(original, ['my-pkg', 'new-pkg'], 'install'),
            `${original}new-pkg  # added by Python extension\r\n`,
        );
    });

    test('preserves a removed hash span as comments and refuses to append an unhashed requirement', () => {
        const continuation = String.fromCharCode(92);
        const original = `pkg==1 ${continuation}\n    --hash=sha256:abc\nother==1\n`;
        assert.throws(() => editRequirements(original, ['other-pkg'], 'install'), /hash checking/);
        const removed = editRequirements(original, ['pkg'], 'uninstall');
        assert.strictEqual(
            removed,
            `# removed by Python extension: pkg==1 ${continuation}\n# removed by Python extension:     --hash=sha256:abc\nother==1\n`,
        );
    });

    test('only writes after a successful command and verification in the session', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'python-requirements-'));
        const file = path.join(root, 'requirements.txt');
        const original = 'existing==1\n';
        const command = createDeferred<void>();
        const started = createDeferred<void>();
        const getPackages = sinon.stub().resolves([{ name: 'existing' }, { name: 'installed' }]);
        const configuration = mock<vscode.WorkspaceConfiguration>();
        when(configuration.get('packageManager.autoUpdateRequirements', false)).thenReturn(true);
        when(mockedVSCodeNamespaces.workspace!.getConfiguration('python', deepEqual(vscode.Uri.file(file)))).thenReturn(
            instance(configuration),
        );
        try {
            await fs.writeFile(file, original);
            const options = {
                file,
                names: ['installed', 'missing'],
                change: 'install' as const,
                getPackages,
                log: new MockOutputChannel('requirements'),
            };
            const operation = runWithRequirementsSync(options, (token, reportErrors) => {
                assert.ok(token);
                assert.strictEqual(reportErrors, true);
                started.resolve();
                return command.promise;
            });
            await started.promise;
            sinon.assert.notCalled(getPackages);
            assert.strictEqual(await fs.readFile(file, 'utf8'), original);
            command.resolve();
            await operation;
            const updated = `${original}installed  # added by Python extension\n`;
            assert.strictEqual(await fs.readFile(file, 'utf8'), updated);

            await assert.rejects(
                runWithRequirementsSync({ ...options, change: 'uninstall' }, async () => {
                    throw new Error('Package command failed');
                }),
                /Package command failed/,
            );
            sinon.assert.calledOnce(getPackages);
            assert.strictEqual(await fs.readFile(file, 'utf8'), updated);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
