import * as path from 'path';
import { arePathsSame, isParentPath } from '../pythonEnvironments/common/externalDependencies';
import { EnvironmentType } from '../pythonEnvironments/info';
import type { PythonRuntimeInstallation } from './runtimeProvider';

const projectNames = ['.venv', '.conda', 'venv', '.virtualenv'];

export interface RankingContext {
    folders: string[];
    home?: string;
    configured?: string;
    active?: string;
    activated?: string;
    searchPath: string[];
    sharedRoots: string[];
}

export function isUnsupportedPython(version: string | undefined): boolean {
    // APK requires CPython 3.8 or later. A missing version is not evidence of incompatibility.
    const match = /^(\d+)\.(\d+)/.exec(version ?? '');
    if (!match || match[1] === '0') {
        return false;
    }
    return Number(match[1]) !== 3 || Number(match[2]) < 8;
}

export function isProjectEnvironment(
    installation: PythonRuntimeInstallation,
    workspaceFolderPaths: readonly string[],
): boolean {
    return workspaceFolderPaths.some(
        (folder) =>
            folder &&
            (isParentPath(installation.pythonPath, folder) ||
                (!!installation.envPath && isParentPath(installation.envPath, folder))),
    );
}

export function environmentRoot(item: PythonRuntimeInstallation): string {
    if (item.sysPrefix) {
        return item.sysPrefix;
    }
    if (item.envPath && !arePathsSame(item.envPath, item.pythonPath)) {
        return item.envPath;
    }
    const dir = path.dirname(item.pythonPath);
    return /^(bin|scripts)$/i.test(path.basename(dir)) ? path.dirname(dir) : dir;
}

export function describeInterpreter(item: PythonRuntimeInstallation, context: RankingContext) {
    const root = environmentRoot(item);
    const name = path.basename(root);
    const owner = path.dirname(root);
    const pixi = path.basename(owner) === 'envs' && path.basename(path.dirname(owner)) === '.pixi';
    const projectOwner = pixi ? path.dirname(path.dirname(owner)) : owner;
    const projectIndex = pixi ? projectNames.length : projectNames.indexOf(name);
    const namedProject = projectIndex >= 0;
    const rootProject = namedProject && context.folders.some(folder => arePathsSame(projectOwner, folder));
    // When a user opens home itself, its shared interpreters are not project environments.
    const project = rootProject || context.folders.some(folder =>
        (!context.home || !isParentPath(context.home, folder)) && isProjectEnvironment(item, [folder]),
    );
    const configured = !!context.configured &&
        (arePathsSame(item.pythonPath, context.configured) || arePathsSame(root, context.configured));
    const activated = !!context.activated && arePathsSame(root, context.activated);
    const active = !!context.active && arePathsSame(item.pythonPath, context.active);
    // Restrict hiding to recognizable project directories under home. A shared
    // env or an explicitly selected interpreter must stay reachable.
    const namedConda = item.envType === EnvironmentType.Conda && path.basename(owner) === 'envs';
    const hidden = namedProject && !namedConda && !project && !configured && !activated && !active &&
        !!context.home && isParentPath(root, context.home) && !arePathsSame(projectOwner, context.home) &&
        !context.searchPath.some(dir => arePathsSame(dir, path.dirname(item.pythonPath))) &&
        !context.sharedRoots.some(dir => isParentPath(root, dir));

    return { configured, activated, active, project, rootProject, projectIndex, hidden };
}

enum Tier {
    Configured,
    Activated,
    ProjectRoot,
    Workspace,
    NamedConda,
    GlobalEnvironment,
    System,
    Unknown,
}

function tier(item: PythonRuntimeInstallation, info: ReturnType<typeof describeInterpreter>): Tier {
    if (info.configured) return Tier.Configured;
    if (info.activated) return Tier.Activated;
    if (info.rootProject) return Tier.ProjectRoot;
    if (info.project) return Tier.Workspace;
    if (item.envType === EnvironmentType.Conda && item.envName && !['base', 'miniconda'].includes(item.envName)) {
        return Tier.NamedConda;
    }
    switch (item.envType) {
        case EnvironmentType.System:
        case EnvironmentType.Global:
        case EnvironmentType.MicrosoftStore:
            return Tier.System;
        case EnvironmentType.Unknown:
            return Tier.Unknown;
        default:
            return Tier.GlobalEnvironment;
    }
}

export function rankInstallations(installations: readonly PythonRuntimeInstallation[], context: RankingContext) {
    const ranked = installations.map(item => {
        const info = describeInterpreter(item, context);
        const version = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(item.version ?? '');
        const preview = item.prerelease || /\d(?:a|b|rc)\d*$/i.test(item.version ?? '');
        return {
            item,
            hidden: info.hidden,
            eligible: !info.hidden && !isUnsupportedPython(item.version),
            demoted: !!preview && !info.configured && !info.activated && !info.rootProject,
            tier: tier(item, info),
            projectIndex: info.rootProject ? info.projectIndex : 0,
            active: info.active,
            major: Number(version?.[1] ?? 0),
            minor: Number(version?.[2] ?? 0),
            patch: Number(version?.[3] ?? 0),
        };
    });
    return ranked.sort((a, b) =>
        Number(b.eligible) - Number(a.eligible) ||
        Number(a.demoted) - Number(b.demoted) ||
        a.tier - b.tier ||
        a.projectIndex - b.projectIndex ||
        Number(b.active) - Number(a.active) ||
        b.major - a.major || b.minor - a.minor || b.patch - a.patch ||
        a.item.pythonPath.localeCompare(b.item.pythonPath),
    );
}
