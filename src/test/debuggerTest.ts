// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { EXTENSION_ROOT_DIR_FOR_TESTS } from './constants';
import { prepareExtensionDevelopmentPaths } from './utils/supervisor';
import { getChannel } from './utils/vscode';

const workspacePath = path.join(__dirname, '..', '..', 'src', 'testMultiRootWkspc', 'multi.code-workspace');
process.env.IS_CI_SERVER_TEST_DEBUGGER = '1';
process.env.VSC_PYTHON_CI_TEST = '1';

async function start() {
    console.log('*'.repeat(100));
    console.log('Start Debugger tests');
    const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
    const channel = getChannel();
    const vscodeExecutablePath = await downloadAndUnzipVSCode(channel);
    await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath: prepareExtensionDevelopmentPaths(vscodeExecutablePath),
        extensionTestsPath: path.join(EXTENSION_ROOT_DIR_FOR_TESTS, 'out', 'test', 'index'),
        launchArgs: [workspacePath],
        version: channel,
        extensionTestsEnv: { ...process.env, UITEST_DISABLE_INSIDERS: '1' },
    });
}
start().catch((ex) => {
    console.error('End Debugger tests (with errors)', ex);
    process.exit(1);
});
