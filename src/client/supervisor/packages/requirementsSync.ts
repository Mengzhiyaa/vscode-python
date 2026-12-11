// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { constants, promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { LanguageRuntimePackage } from '../types/supervisor-api';
import { extractRequirementName, normalizePackageName } from './requirementsFile';

const addedComment = '# added by Python extension';
const removedPrefix = '# removed by Python extension: ';
const writes = new Map<string, Promise<void>>();

type PackageChange = 'install' | 'uninstall';

function hasUnsavedEdits(file: string): boolean {
    const { textDocuments } = vscode.workspace;
    return Array.isArray(textDocuments) && textDocuments.some((doc) => doc.isDirty && doc.uri.fsPath === file);
}

/** Update top-level declarations and preserve unrelated lines and their line endings. */
export function editRequirements(content: string, verifiedNames: readonly string[], change: PackageChange): string {
    const names = new Map(verifiedNames.map((name) => [normalizePackageName(name), name]));
    const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const output: string[] = [];
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
    if (bom && lines[0]) {
        lines[0] = lines[0].slice(1);
    }

    for (let index = 0; index < lines.length; index += 1) {
        const first = lines[index];
        const prefix = extractRequirementName(first);
        const remainder = first
            .trimStart()
            .slice(prefix?.length ?? 0)
            .trimStart();
        const declared = !remainder || /^[\[<>=!~;@#\\]/.test(remainder) ? prefix : undefined;
        const name = declared && normalizePackageName(declared);
        let end = index;
        while (end + 1 < lines.length && lines[end].trimEnd().endsWith('\\')) {
            end += 1;
        }
        if (declared) {
            while (end + 1 < lines.length && /^\s*--hash(?:[=\s]|$)/.test(lines[end + 1])) {
                end += 1;
            }
        }
        const span = lines.slice(index, end + 1);
        if (name && names.has(name) && change === 'uninstall') {
            if (span.length > 1 || !first.trimEnd().endsWith(` ${addedComment}`)) {
                output.push(...span.map((line) => `${removedPrefix}${line}`));
            }
        } else {
            output.push(...span);
            if (name) {
                names.delete(name);
            }
        }
        index = end;
    }

    if (change === 'install' && names.size > 0) {
        const usesHashes = lines.some((line) =>
            /(^|\s)--(?:hash|require-hashes)(?:[=\s]|$)/.test(line.replace(/(^|\s)#.*$/, '')),
        );
        if (usesHashes) {
            throw new Error('Adding unhashed requirements would invalidate hash checking.');
        }
        const lastLine = output[output.length - 1];
        if (lastLine?.trimEnd().endsWith('\\') && !lastLine.trimStart().startsWith('#')) {
            throw new Error('The requirements file ends with an incomplete continuation.');
        }
        if (lastLine && !lastLine.endsWith('\n')) {
            output.push(eol);
        }
        output.push(...Array.from(names.values(), (name) => `${name}  ${addedComment}${eol}`));
    }
    return bom + output.join('');
}

async function writeRequirements(file: string, original: string, edited: string): Promise<void> {
    const { mode } = await fs.stat(file);
    await fs.access(file, constants.W_OK);
    const dir = await fs.mkdtemp(path.join(path.dirname(file), '.python-requirements-'));
    try {
        const staged = path.join(dir, 'requirements.txt');
        await fs.writeFile(staged, edited, { mode });
        await fs.chmod(staged, mode & 0o777);
        if (hasUnsavedEdits(file) || (await fs.readFile(file, 'utf8')) !== original) {
            throw new Error('The requirements file changed while the update was being prepared.');
        }
        await fs.rename(staged, file);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

/** Wait for the package command, then verify the result before modifying the manifest. */
export async function runWithRequirementsSync(
    options: {
        file: string | undefined;
        names: readonly string[];
        change: PackageChange;
        getPackages: (token: vscode.CancellationToken) => Promise<LanguageRuntimePackage[]>;
        log: vscode.LogOutputChannel;
        token?: vscode.CancellationToken;
    },
    run: (token: vscode.CancellationToken | undefined, reportErrors: boolean) => Promise<void>,
): Promise<void> {
    const { file, names, change, getPackages, log, token } = options;
    const enabled =
        file &&
        vscode.workspace
            .getConfiguration('python', vscode.Uri.file(file))
            ?.get<boolean>('packageManager.autoUpdateRequirements', false);
    if (!file || !enabled) {
        return run(token, false);
    }

    const source = new vscode.CancellationTokenSource();
    const commandToken = token ?? source.token;
    try {
        await run(commandToken, true);
        if (commandToken.isCancellationRequested) {
            return;
        }

        try {
            const physicalFile = await fs.realpath(file);
            const key = process.platform === 'win32' ? physicalFile.toLowerCase() : physicalFile;
            const previous = writes.get(key) ?? Promise.resolve();
            const write = previous
                .catch(() => undefined)
                .then(async () => {
                    const packages = await getPackages(commandToken);
                    if (commandToken.isCancellationRequested) {
                        return;
                    }
                    const installed = new Set(packages.map(({ name }) => normalizePackageName(name)));
                    const verifiedNames = names.filter(
                        (name) =>
                            /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name) &&
                            installed.has(normalizePackageName(name)) === (change === 'install'),
                    );
                    const original = await fs.readFile(physicalFile, 'utf8');
                    const updated = editRequirements(original, verifiedNames, change);
                    if (original !== updated && !commandToken.isCancellationRequested) {
                        if (hasUnsavedEdits(file)) {
                            throw new Error('Save outstanding edits before updating the requirements file.');
                        }
                        await writeRequirements(physicalFile, original, updated);
                    }
                });
            writes.set(key, write);
            try {
                await write;
            } finally {
                if (writes.get(key) === write) {
                    writes.delete(key);
                }
            }
        } catch (error) {
            if (!commandToken.isCancellationRequested) {
                log.warn(`[Python Packages] Could not synchronize ${file}: ${error}`);
                void vscode.window.showWarningMessage(
                    vscode.l10n.t('The package command finished, but requirements.txt could not be updated.'),
                );
            }
        }
    } finally {
        source.dispose();
    }
}
