// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { useWorkspacePath } from '../../../client/pythonEnvironments/creation/common/workspacePath';

suite('Created Python environment paths', () => {
    test('matches the watcher path without changing environments outside the workspace', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'python-workspace-'));
        try {
            const workspace = path.join(root, 'project');
            const link = path.join(root, 'linked');
            await fs.mkdir(workspace);
            await fs.symlink(workspace, link, 'junction');
            const physical = await fs.realpath(workspace);
            const inside = path.join(physical, '.venv', 'python');
            const outside = path.join(`${physical}-other`, '.venv', 'python');

            assert.strictEqual(useWorkspacePath(inside, link), path.join(link, '.venv', 'python'));
            assert.strictEqual(useWorkspacePath(outside, link), outside);
            assert.strictEqual(useWorkspacePath(inside, path.join(root, 'missing')), inside);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
