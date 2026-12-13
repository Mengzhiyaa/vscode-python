import { resolveCliArgsFromVSCodeExecutablePath } from '@vscode/test-electron';
import * as path from 'path';
import * as fs from '../../client/common/platform/fs-paths';
import { EXTENSION_ROOT_DIR_FOR_TESTS } from '../constants';

// cross-spawn handles VS Code's Windows .cmd launcher and paths with spaces.
const crossSpawn: { sync: typeof import('child_process').spawnSync } = require('cross-spawn');

export function prepareExtensionDevelopmentPaths(
    vscodeExecutablePath: string,
    pythonExtensionPath = EXTENSION_ROOT_DIR_FOR_TESTS,
): string[] {
    const vsix = process.env.CODE_SUPERVISOR_VSIX;
    if (vsix) {
        const packagePath = path.resolve(EXTENSION_ROOT_DIR_FOR_TESTS, vsix);
        if (!fs.pathExistsSync(packagePath)) {
            throw new Error(`Supervisor VSIX not found: ${packagePath}`);
        }

        // Use the same isolated profile as runTests. Only Python should load as a development extension.
        const [cli, ...profile] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
        const install = () =>
            crossSpawn.sync(cli, [...profile, '--install-extension', packagePath, '--force'], {
                // A remote terminal's CLI hook would redirect the install to the developer's editor.
                env: { ...process.env, VSCODE_IPC_HOOK_CLI: undefined },
                stdio: 'inherit',
            });
        let result = install();
        // Electron's CLI can abort during shutdown after writing the VSIX. Its
        // shell launcher reports SIGABRT as 134. Require a clean installation.
        if (!result.error && process.platform === 'linux' && (result.status === 134 || result.signal === 'SIGABRT')) {
            console.warn('VS Code CLI aborted while installing Supervisor. Retrying once.');
            result = install();
        }
        if (result.error) {
            throw result.error;
        }
        if (result.status !== 0) {
            throw new Error(`Failed to install ${packagePath} (exit ${result.status ?? result.signal})`);
        }
        return [pythonExtensionPath];
    }

    // Local development can still launch both extensions directly from their source checkouts.
    const configuredPath = process.env.CODE_SUPERVISOR_PATH ?? '../vscode-supervisor';
    const resolvedPath = path.resolve(EXTENSION_ROOT_DIR_FOR_TESTS, configuredPath);
    const manifestPath = path.join(resolvedPath, 'package.json');

    if (!fs.pathExistsSync(manifestPath)) {
        throw new Error(
            `vscode-supervisor extension manifest not found: ${manifestPath}. ` +
                'Set CODE_SUPERVISOR_PATH to the supervisor repository path.',
        );
    }

    console.info(`Loading vscode-supervisor from ${resolvedPath}`);
    return [pythonExtensionPath, resolvedPath];
}
