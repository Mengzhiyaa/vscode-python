// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { readFile, unlink } from 'fs/promises';
import { CancellationError, l10n, ProgressLocation, WorkspaceFolder } from 'vscode';
import { PVSC_EXTENSION_ID } from '../../../common/constants';
import { pathExists } from '../../../common/platform/fs-paths';
import { CreateEnv } from '../../../common/utils/localize';
import { MultiStepAction, showQuickPickWithBack, withProgress } from '../../../common/vscodeApis/windowApis';
import { isTrusted } from '../../../common/vscodeApis/workspaceApis';
import { traceError, traceVerbose } from '../../../logging';
import { getLocatedUvCommand, runUv } from '../../common/environmentManagers/uv';
import { getVenvPath, getVenvPython, showErrorMessageWithLogs } from '../common/commonUtils';
import { pickWorkspaceFolder } from '../common/workspaceSelection';
import {
    CreateEnvironmentOptions,
    CreateEnvironmentProvider,
    CreateEnvironmentResult,
} from '../proposed.createEnvApis';
import { CreateEnvironmentOptionsInternal } from '../types';
import { deleteEnvironment, ExistingVenvAction, pickExistingVenvAction, pickPackagesToInstall } from './venvUtils';

export const UvCreationProviderId = `${PVSC_EXTENSION_ID}:uv`;

export function getUvProjectEnvironment(workspace: WorkspaceFolder): string {
    return path.resolve(workspace.uri.fsPath, process.env.UV_PROJECT_ENVIRONMENT || '.venv');
}

interface UvPythonChoice {
    label: string;
    detail?: string;
    python?: string;
}

async function getPythonChoices(cwd: string): Promise<UvPythonChoice[]> {
    const choices: UvPythonChoice[] = [{ label: l10n.t('Use the project and uv defaults') }];
    try {
        const output = await runUv(['python', 'list', '--output-format', 'json'], cwd);
        const versions: unknown = JSON.parse(output);
        if (Array.isArray(versions)) {
            const seen = new Set<string>();
            for (const entry of versions) {
                if (
                    entry?.implementation !== 'cpython' ||
                    entry.variant !== 'default' ||
                    typeof entry.version !== 'string' ||
                    !/^3\.(?:[89]|1[0-5])\.\d+$/.test(entry.version)
                ) {
                    continue;
                }
                const python =
                    typeof entry.path === 'string' && path.isAbsolute(entry.path) ? entry.path : entry.version;
                if (!seen.has(python)) {
                    seen.add(python);
                    choices.push({ label: `Python ${entry.version}`, detail: entry.path ?? undefined, python });
                }
            }
        }
    } catch (error) {
        traceVerbose('Could not list Python versions available to uv:', error);
    }
    return choices;
}

export class UvCreationProvider implements CreateEnvironmentProvider {
    readonly id = UvCreationProviderId;
    readonly name = 'uv';
    readonly description = l10n.t('Create a virtual environment using uv');
    readonly tools = ['uv'];

    async createEnvironment(
        options?: CreateEnvironmentOptions & CreateEnvironmentOptionsInternal,
    ): Promise<CreateEnvironmentResult | undefined> {
        if (isTrusted() === false) {
            return undefined;
        }
        const workspace = options?.workspaceFolder ?? ((await pickWorkspaceFolder()) as WorkspaceFolder | undefined);
        if (!workspace || workspace.uri.scheme !== 'file') {
            return undefined;
        }
        try {
            await getLocatedUvCommand();
        } catch (error) {
            await showErrorMessageWithLogs(l10n.t('Install uv to create or restore a uv environment.'));
            return { error: error as Error };
        }

        const cwd = workspace.uri.fsPath;
        const restore = options?.restoreUvLock === true;
        const envPath = restore ? getUvProjectEnvironment(workspace) : getVenvPath(workspace);
        const python = getVenvPython(envPath);
        let interpreter = options?.interpreter;
        let dependencies: Awaited<ReturnType<typeof pickPackagesToInstall>>;
        let recreate = false;
        if (!restore) {
            const action = await pickExistingVenvAction(workspace);
            if (action === ExistingVenvAction.UseExisting) {
                return { path: python, workspaceFolder: workspace };
            }
            recreate = action === ExistingVenvAction.Recreate;
            if (!interpreter) {
                const selection = await showQuickPickWithBack(await getPythonChoices(cwd), {
                    placeHolder: CreateEnv.Venv.selectPythonPlaceHolder,
                    matchOnDetail: true,
                });
                if (!selection || Array.isArray(selection)) {
                    throw MultiStepAction.Cancel;
                }
                interpreter = selection.python;
            }
            if (options?.installPackages ?? true) {
                dependencies = await pickPackagesToInstall(workspace);
            }
        }

        return withProgress(
            { location: ProgressLocation.Notification, title: CreateEnv.statusTitle, cancellable: true },
            async (progress, token) => {
                try {
                    progress.report({ message: CreateEnv.Venv.creating });
                    if (restore) {
                        await runUv(['sync', '--locked'], cwd, token);
                    } else {
                        if (recreate && !(await deleteEnvironment(workspace, interpreter))) {
                            return undefined;
                        }
                        const args = ['venv', '--no-project', '--seed', envPath];
                        if (interpreter) {
                            args.push('--python', interpreter);
                        }
                        const gitignore = path.join(envPath, '.gitignore');
                        const removeGeneratedIgnore =
                            options?.ignoreSourceControl === false && !(await pathExists(gitignore));
                        await runUv(args, cwd, token);
                        if (
                            removeGeneratedIgnore &&
                            (await readFile(gitignore, 'utf8').catch(() => '')).trim() === '*'
                        ) {
                            await unlink(gitignore);
                        }
                        const requirements = dependencies?.flatMap(({ installType, installItem }) =>
                            installType === 'requirements' && installItem ? ['-r', installItem] : [],
                        );
                        const extras = dependencies?.flatMap(({ installType, installItem }) =>
                            installType === 'toml' && installItem ? [installItem] : [],
                        );
                        const editable = extras?.length ? `.[${extras.join(',')}]` : '.';
                        const packages = dependencies?.some(({ installType }) => installType === 'toml')
                            ? ['-e', editable, ...(requirements ?? [])]
                            : requirements ?? [];
                        if (packages.length) {
                            await runUv(['pip', 'install', '--python', python, ...packages], cwd, token);
                        }
                    }
                    if (!(await pathExists(python))) {
                        throw new Error(`uv did not create the expected interpreter at ${python}.`);
                    }
                    return { path: python, workspaceFolder: workspace };
                } catch (error) {
                    if (error instanceof CancellationError || token.isCancellationRequested) {
                        return undefined;
                    }
                    traceError(error);
                    await showErrorMessageWithLogs(CreateEnv.Venv.errorCreatingEnvironment);
                    return { error: error as Error };
                }
            },
        );
    }
}
