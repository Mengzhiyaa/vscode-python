// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { CancellationTokenSource, Uri, WorkspaceFolder } from 'vscode';
import * as fsApi from '../../../../client/common/platform/fs-paths';
import * as windowApis from '../../../../client/common/vscodeApis/windowApis';
import * as workspaceApis from '../../../../client/common/vscodeApis/workspaceApis';
import * as uv from '../../../../client/pythonEnvironments/common/environmentManagers/uv';
import { getVenvPython } from '../../../../client/pythonEnvironments/creation/common/commonUtils';
import {
    getUvProjectEnvironment,
    UvCreationProvider,
} from '../../../../client/pythonEnvironments/creation/provider/uvCreationProvider';
import * as venvUtils from '../../../../client/pythonEnvironments/creation/provider/venvUtils';

suite('uv environment creation', () => {
    const uri = Uri.file(path.join(os.tmpdir(), 'uv project'));
    const workspace: WorkspaceFolder = { uri, name: 'uv project', index: 0 };
    const root = uri.fsPath;
    let tokenSource: CancellationTokenSource;
    let run: sinon.SinonStub;

    setup(() => {
        tokenSource = new CancellationTokenSource();
        sinon.stub(workspaceApis, 'isTrusted').returns(true);
        sinon.stub(fsApi, 'pathExists').resolves(true);
        sinon.stub(uv, 'getLocatedUvCommand').resolves('uv');
        run = sinon.stub(uv, 'runUv').resolves('');
        sinon
            .stub(windowApis, 'withProgress')
            .callsFake((_, callback) => callback({ report: () => undefined }, tokenSource.token));
    });

    teardown(() => {
        tokenSource.dispose();
        sinon.restore();
    });

    test('lets uv resolve the project Python when the default choice is selected', async () => {
        sinon.stub(venvUtils, 'pickExistingVenvAction').resolves(venvUtils.ExistingVenvAction.Create);
        run.withArgs(['python', 'list', '--output-format', 'json'], root).resolves('[]');
        sinon.stub(windowApis, 'showQuickPickWithBack').callsFake(async (items) => (await items)[0]);

        const result = await new UvCreationProvider().createEnvironment({
            workspaceFolder: workspace,
            installPackages: false,
        });

        const environment = path.join(root, '.venv');
        assert.strictEqual(result?.path, getVenvPython(environment));
        sinon.assert.calledWithExactly(
            run.secondCall,
            ['venv', '--no-project', '--seed', environment],
            root,
            tokenSource.token,
        );
    });

    test('restores a lock without rewriting it and selects the configured project environment', async () => {
        const oldEnvironment = process.env.UV_PROJECT_ENVIRONMENT;
        process.env.UV_PROJECT_ENVIRONMENT = 'environments/project';
        try {
            const result = await new UvCreationProvider().createEnvironment({
                workspaceFolder: workspace,
                restoreUvLock: true,
            });

            sinon.assert.calledOnceWithExactly(run, ['sync', '--locked'], root, tokenSource.token);
            assert.strictEqual(getUvProjectEnvironment(workspace), path.join(root, 'environments', 'project'));
            assert.strictEqual(result?.path, getVenvPython(path.join(root, 'environments', 'project')));
        } finally {
            if (oldEnvironment === undefined) {
                delete process.env.UV_PROJECT_ENVIRONMENT;
            } else {
                process.env.UV_PROJECT_ENVIRONMENT = oldEnvironment;
            }
        }
    });
});
