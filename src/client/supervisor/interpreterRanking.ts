// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { realpathSync } from 'fs';
import * as path from 'path';
import { getUserHomeDir } from '../common/utils/platform';
import { PythonEnvType } from '../pythonEnvironments/base/info';
import { isParentPath, normCasePath } from '../pythonEnvironments/common/externalDependencies';
import { EnvironmentType, PythonEnvironment, virtualEnvTypes } from '../pythonEnvironments/info';

const projectEnvironmentNames = new Set(['.venv', 'venv', '.virtualenv', '.conda']);

export type InterpreterPickerGroup = 'project' | 'named' | 'other' | 'unsupported';

function pathSpellings(value: string): string[] {
    try {
        return [value, realpathSync(value)];
    } catch {
        return [value];
    }
}

function environmentRoot(interpreter: PythonEnvironment): string {
    const root = interpreter.sysPrefix || interpreter.envPath;
    if (root && normCasePath(root) !== normCasePath(interpreter.path)) {
        return root;
    }
    const executableDir = path.dirname(interpreter.path);
    return /^(bin|scripts)$/i.test(path.basename(executableDir)) ? path.dirname(executableDir) : executableDir;
}

function projectOwner(interpreter: PythonEnvironment): string | undefined {
    const root = environmentRoot(interpreter);
    const parent = path.dirname(root);
    const grandparent = path.dirname(parent);
    if (path.basename(parent) === 'envs' && path.basename(grandparent) === '.pixi') {
        return path.dirname(grandparent);
    }
    if (
        projectEnvironmentNames.has(path.basename(root).toLowerCase()) ||
        (interpreter.envType === EnvironmentType.Conda &&
            interpreter.envPath &&
            !interpreter.envName &&
            path.basename(parent) !== 'envs')
    ) {
        return parent;
    }
    return undefined;
}

function versionStatus(interpreter: PythonEnvironment, maximumMinor: number): number {
    const { version } = interpreter;
    if (!version || version.major <= 0 || version.minor < 0) {
        return 2;
    }
    if (version.major !== 3 || version.minor < 8 || version.minor > maximumMinor) {
        return 3;
    }
    const prerelease = version.prerelease?.[0];
    return (prerelease && prerelease !== 'final') || /\d(?:a|b|rc)\d*$/i.test(version.raw) ? 1 : 0;
}

export function createInterpreterRanking(options: {
    workspacePaths: readonly string[];
    primaryWorkspacePath?: string;
    explicitPath?: string;
    home?: string;
    maximumMinor?: number;
}) {
    const {
        workspacePaths,
        primaryWorkspacePath,
        explicitPath,
        home = getUserHomeDir(),
        maximumMinor = Infinity,
    } = options;
    const workspaces = workspacePaths.flatMap(pathSpellings);
    const primary = primaryWorkspacePath ? pathSpellings(primaryWorkspacePath) : [];
    const homePaths = home ? pathSpellings(home) : [];
    const userOwners = new Set(
        [...homePaths.flatMap((dir) => [dir, path.join(dir, '.virtualenvs')]), process.env.WORKON_HOME]
            .filter((value): value is string => !!value)
            .flatMap(pathSpellings)
            .map(normCasePath),
    );
    const searchPath = new Set((process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(normCasePath));
    const explicitKey = explicitPath && normCasePath(explicitPath);

    const isExplicit = ({ path: executable }: PythonEnvironment) =>
        !!explicitKey && normCasePath(executable) === explicitKey;
    const isInside = (interpreter: PythonEnvironment, dirs: string[]) =>
        dirs.some((dir) => isParentPath(interpreter.path, dir) || isParentPath(environmentRoot(interpreter), dir));

    function isVisible(interpreter: PythonEnvironment): boolean {
        if (!interpreter.path || interpreter.path === 'python') {
            return false;
        }
        const owner = projectOwner(interpreter);
        return (
            !owner ||
            isExplicit(interpreter) ||
            isInside(interpreter, workspaces) ||
            !isInside(interpreter, homePaths) ||
            userOwners.has(normCasePath(owner)) ||
            searchPath.has(normCasePath(path.dirname(interpreter.path)))
        );
    }

    function locality(interpreter: PythonEnvironment): number {
        if (isInside(interpreter, primary)) {
            return 0;
        }
        if (isInside(interpreter, workspaces)) {
            return 1;
        }
        const namedEnvironment =
            virtualEnvTypes.includes(interpreter.envType) ||
            (interpreter.envType === EnvironmentType.Pyenv && interpreter.type === PythonEnvType.Virtual);
        if (namedEnvironment && interpreter.envName && interpreter.envName !== 'base') {
            return 2;
        }
        return 3;
    }

    function compare(a: PythonEnvironment, b: PythonEnvironment): number {
        return (
            Number(isExplicit(b)) - Number(isExplicit(a)) ||
            versionStatus(a, maximumMinor) - versionStatus(b, maximumMinor) ||
            locality(a) - locality(b) ||
            (b.version?.minor ?? -1) - (a.version?.minor ?? -1) ||
            (b.version?.patch ?? -1) - (a.version?.patch ?? -1) ||
            a.path.localeCompare(b.path)
        );
    }

    return {
        compare,
        group(interpreter: PythonEnvironment): InterpreterPickerGroup {
            if (versionStatus(interpreter, maximumMinor) === 3) {
                return 'unsupported';
            }
            return (['project', 'project', 'named', 'other'] as const)[locality(interpreter)];
        },
        isVisible,
        canRecommend: (interpreter: PythonEnvironment) =>
            isExplicit(interpreter) || versionStatus(interpreter, maximumMinor) < 3,
    };
}
