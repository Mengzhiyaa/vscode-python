import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { EXTENSION_ROOT_DIR_FOR_TESTS } from './constants';
import { initializeLogger } from './testLogger';
import { prepareExtensionDevelopmentPaths } from './utils/supervisor';
import { getChannel } from './utils/vscode';

const workspacePath = path.join(__dirname, '..', '..', 'src', 'testMultiRootWkspc', 'multi.code-workspace');
process.env.IS_CI_SERVER_TEST_DEBUGGER = '';
process.env.VSC_PYTHON_CI_TEST = '1';

initializeLogger();

async function start() {
    console.log('*'.repeat(100));
    console.log('Start Multiroot tests');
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
    console.error('End Multiroot tests (with errors)', ex);
    process.exit(1);
});
