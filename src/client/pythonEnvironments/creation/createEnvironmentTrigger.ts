// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { Disposable, l10n, Uri, WorkspaceFolder } from 'vscode';
import {
    fileContainsInlineDependencies,
    hasKnownFiles,
    hasRequirementFiles,
    isGlobalPythonSelected,
    shouldPromptToCreateEnv,
    isCreateEnvWorkspaceCheckNotRun,
    disableCreateEnvironmentTrigger,
} from './common/createEnvTriggerUtils';
import {
    getWorkspaceFolder,
    getWorkspaceFolders,
    isTrusted,
    onDidChangeWorkspaceFolders,
} from '../../common/vscodeApis/workspaceApis';
import { traceError, traceInfo, traceVerbose } from '../../logging';
import { hasPrefixCondaEnv, hasVenv } from './common/commonUtils';
import { showInformationMessage } from '../../common/vscodeApis/windowApis';
import { Common, CreateEnv } from '../../common/utils/localize';
import { executeCommand, registerCommand } from '../../common/vscodeApis/commandApis';
import { Commands } from '../../common/constants';
import { Resource } from '../../common/types';
import { IActivatedEnvironmentLaunch } from '../../interpreter/contracts';
import { sendTelemetryEvent } from '../../telemetry';
import { EventName } from '../../telemetry/constants';
import { pathExists } from '../../common/platform/fs-paths';
import { getUvProjectEnvironment, UvCreationProviderId } from './provider/uvCreationProvider';
import { CreateEnvironmentOptionsInternal } from './types';

export enum CreateEnvironmentCheckKind {
    /**
     * Checks if environment creation is needed based on file location and content.
     */
    File = 'file',

    /**
     * Checks if environment creation is needed based on workspace contents.
     */
    Workspace = 'workspace',
}

export interface CreateEnvironmentTriggerOptions {
    force?: boolean;
}

let activatedEnvironmentLaunch: IActivatedEnvironmentLaunch | undefined;
const uvRestorePrompts = new Set<string>();
const offeredUvRestore = new Set<string>();

async function tryOfferUvRestore(workspace: WorkspaceFolder, force = false): Promise<boolean> {
    const root = workspace.uri.fsPath;
    if (!(await pathExists(path.join(root, 'uv.lock')))) {
        return false;
    }
    const blocked = await Promise.all([
        pathExists(path.join(root, 'pixi.lock')),
        hasPrefixCondaEnv(workspace),
        pathExists(path.join(getUvProjectEnvironment(workspace), 'pyvenv.cfg')),
    ]);
    if (blocked.some(Boolean) || uvRestorePrompts.has(root) || (!force && offeredUvRestore.has(root))) {
        return true;
    }

    const restore = l10n.t('Restore Environment');
    uvRestorePrompts.add(root);
    offeredUvRestore.add(root);
    try {
        const selection = await showInformationMessage(
            l10n.t('Restore the Python environment for {0} from uv.lock?', workspace.name),
            restore,
            Common.doNotShowAgain,
        );
        if (selection === restore) {
            const options: CreateEnvironmentOptionsInternal = {
                workspaceFolder: workspace,
                providerId: UvCreationProviderId,
                restoreUvLock: true,
            };
            await executeCommand(Commands.Create_Environment, options);
        } else if (selection === Common.doNotShowAgain) {
            disableCreateEnvironmentTrigger();
        }
    } catch (error) {
        traceError('Could not restore the uv environment', error);
    } finally {
        uvRestorePrompts.delete(root);
    }
    return true;
}

async function createEnvironmentCheckForWorkspace(uri: Uri, force?: boolean): Promise<void> {
    const workspace = getWorkspaceFolder(uri);
    if (!workspace) {
        traceInfo(`CreateEnv Trigger - Workspace not found for ${uri.fsPath}`);
        return;
    }
    if (isTrusted() === false || workspace.uri.scheme !== 'file' || (await tryOfferUvRestore(workspace, force))) {
        return;
    }

    const missingRequirements = async (workspaceFolder: WorkspaceFolder) =>
        !(await hasRequirementFiles(workspaceFolder));

    const isNonGlobalPythonSelected = async (workspaceFolder: WorkspaceFolder) => {
        await activatedEnvironmentLaunch?.waitForSelection();
        return !(await isGlobalPythonSelected(workspaceFolder));
    };

    // Skip showing the Create Environment prompt if one of the following is True:
    // 1. The workspace already has a ".venv" or ".conda" env
    // 2. The workspace does NOT have "requirements.txt" or "requirements/*.txt" files
    // 3. The workspace has known files for other environment types like environment.yml, conda.yml, poetry.lock, etc.
    // 4. The selected python is NOT classified as a global python interpreter
    const skipPrompt: boolean = (
        await Promise.all([
            hasVenv(workspace),
            hasPrefixCondaEnv(workspace),
            missingRequirements(workspace),
            hasKnownFiles(workspace),
            isNonGlobalPythonSelected(workspace),
        ])
    ).some((r) => r);

    if (skipPrompt) {
        sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_RESULT, undefined, { result: 'criteria-not-met' });
        traceInfo(`CreateEnv Trigger - Skipping for ${uri.fsPath}`);
        return;
    }

    sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_RESULT, undefined, { result: 'criteria-met' });
    const selection = await showInformationMessage(
        CreateEnv.Trigger.workspaceTriggerMessage,
        CreateEnv.Trigger.createEnvironment,
        Common.doNotShowAgain,
    );

    if (selection === CreateEnv.Trigger.createEnvironment) {
        try {
            await executeCommand(Commands.Create_Environment);
        } catch (error) {
            traceError('CreateEnv Trigger - Error while creating environment: ', error);
        }
    } else if (selection === Common.doNotShowAgain) {
        disableCreateEnvironmentTrigger();
    }
}

function runOnceWorkspaceCheck(uri: Uri, options: CreateEnvironmentTriggerOptions = {}): Promise<void> {
    if (isCreateEnvWorkspaceCheckNotRun() || options?.force) {
        return createEnvironmentCheckForWorkspace(uri, options.force);
    }
    sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_RESULT, undefined, { result: 'already-ran' });
    traceVerbose('CreateEnv Trigger - skipping this because it was already run');
    return Promise.resolve();
}

async function createEnvironmentCheckForFile(uri: Uri, options?: CreateEnvironmentTriggerOptions): Promise<void> {
    if (await fileContainsInlineDependencies(uri)) {
        // TODO: Handle create environment for each file here.
        // pending acceptance of PEP-722/PEP-723

        // For now we do the same thing as for workspace.
        await runOnceWorkspaceCheck(uri, options);
    }

    // If the file does not have any inline dependencies, then we do the same thing
    // as for workspace.
    await runOnceWorkspaceCheck(uri, options);
}

export async function triggerCreateEnvironmentCheck(
    kind: CreateEnvironmentCheckKind,
    uri: Resource,
    options?: CreateEnvironmentTriggerOptions,
): Promise<void> {
    if (!uri) {
        sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_RESULT, undefined, { result: 'no-uri' });
        traceVerbose('CreateEnv Trigger - Skipping No URI provided');
        return;
    }

    if (shouldPromptToCreateEnv()) {
        if (kind === CreateEnvironmentCheckKind.File) {
            await createEnvironmentCheckForFile(uri, options);
        } else {
            await runOnceWorkspaceCheck(uri, options);
        }
    } else {
        sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_RESULT, undefined, { result: 'turned-off' });
        traceVerbose('CreateEnv Trigger - turned off in settings');
    }
}

export function triggerCreateEnvironmentCheckNonBlocking(
    kind: CreateEnvironmentCheckKind,
    uri: Resource,
    options?: CreateEnvironmentTriggerOptions,
): void {
    // The Event loop for Node.js runs functions with setTimeout() with lower priority than setImmediate.
    // This is done to intentionally avoid blocking anything that the user wants to do.
    setTimeout(() => triggerCreateEnvironmentCheck(kind, uri, options).ignoreErrors(), 0);
}

export function registerCreateEnvironmentTriggers(
    disposables: Disposable[],
    launch: IActivatedEnvironmentLaunch,
): void {
    activatedEnvironmentLaunch = launch;
    const offerWorkspaceRestores = async (folders: readonly WorkspaceFolder[]) => {
        if (isTrusted() === false) {
            return;
        }
        for (const folder of folders) {
            if (folder.uri.scheme === 'file' && shouldPromptToCreateEnv()) {
                await tryOfferUvRestore(folder);
            }
        }
    };
    const onError = (error: unknown) => traceError('Could not check workspaces for uv environments', error);
    const initialCheck = setTimeout(() => {
        void offerWorkspaceRestores(getWorkspaceFolders() ?? []).catch(onError);
    }, 0);
    disposables.push(
        new Disposable(() => {
            clearTimeout(initialCheck);
            if (activatedEnvironmentLaunch === launch) {
                activatedEnvironmentLaunch = undefined;
                offeredUvRestore.clear();
            }
        }),
        onDidChangeWorkspaceFolders(({ added, removed }) => {
            removed.forEach((folder) => offeredUvRestore.delete(folder.uri.fsPath));
            void offerWorkspaceRestores(added).catch(onError);
        }),
        registerCommand(Commands.Create_Environment_Check, (file: Resource) => {
            sendTelemetryEvent(EventName.ENVIRONMENT_CHECK_TRIGGER, undefined, { trigger: 'as-command' });
            triggerCreateEnvironmentCheckNonBlocking(CreateEnvironmentCheckKind.File, file, { force: true });
        }),
    );
}
