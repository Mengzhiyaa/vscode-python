// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as os from 'os';
import * as path from 'path';
import { realpath, readFile } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { CancellationError, CancellationToken } from 'vscode';
import { traceVerbose } from '../../../logging';
import { exec, isParentPath } from '../externalDependencies';

interface UvInstallation {
    command: string;
    pythonDirectory: string;
}

let locatedUv: Promise<UvInstallation | undefined> | undefined;

async function locateUv(): Promise<UvInstallation | undefined> {
    const binary = process.platform === 'win32' ? 'uv.exe' : 'uv';
    for (const candidate of ['uv', path.join(os.homedir(), '.local', 'bin', binary),
        path.join(os.homedir(), '.cargo', 'bin', binary)]) {
        try {
            const result = await exec(candidate, ['--color', 'never', 'python', 'dir'], { throwOnStdErr: true });
            const pythonDirectory = result.stdout.trim();
            if (pythonDirectory) { return { command: candidate, pythonDirectory }; }
        } catch { /* Try the next installation location. */ }
    }
    return undefined;
}

async function getUvInstallation(): Promise<UvInstallation> {
    locatedUv ??= locateUv();
    const installation = await locatedUv;
    if (!installation) {
        locatedUv = undefined;
        throw new Error('uv is not available. Install uv to use this environment\'s package manager.');
    }
    return installation;
}

export async function getLocatedUvCommand(): Promise<string> {
    return (await getUvInstallation()).command;
}

export async function isUvInstalled(): Promise<boolean> {
    try { await getLocatedUvCommand(); return true; } catch { return false; }
}

const execUvFile = promisify(execFile);

/** Run uv in the project so its configuration and Python preference apply. */
export async function runUv(args: string[], cwd: string, token?: CancellationToken): Promise<string> {
    const command = await getLocatedUvCommand();
    const abort = new AbortController();
    const cancellation = token?.onCancellationRequested(() => abort.abort());
    try {
        if (token?.isCancellationRequested) {
            throw new CancellationError();
        }
        const { stdout, stderr } = await execUvFile(command, ['--color', 'never', ...args], {
            cwd,
            signal: abort.signal,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
        });
        if (stderr.trim()) {
            traceVerbose(stderr.trim());
        }
        return stdout;
    } catch (error) {
        if (token?.isCancellationRequested) {
            throw new CancellationError();
        }
        throw error;
    } finally {
        cancellation?.dispose();
    }
}

/** Recognizes uv-created venvs and installations in uv's managed Python directory. */
export async function isUvEnvironment(interpreterPath: string): Promise<boolean> {
    let installation: UvInstallation;
    try { installation = await getUvInstallation(); } catch { return false; }
    try {
        const [interpreter, directory] = await Promise.all([realpath(interpreterPath), realpath(installation.pythonDirectory)]);
        if (isParentPath(interpreter, directory)) { return true; }
    } catch { /* A uv-created venv can still be identified by its configuration. */ }
    const directory = path.dirname(interpreterPath);
    for (const file of [path.join(directory, '..', 'pyvenv.cfg'), path.join(directory, 'pyvenv.cfg')]) {
        try {
            if (/^\s*uv\s*=/mi.test(await readFile(file, 'utf8'))) { return true; }
        } catch { /* This interpreter layout may not have this candidate file. */ }
    }
    return false;
}
