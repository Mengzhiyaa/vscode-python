import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FileSystemPathUtils } from '../common/platform/fs-paths';
import type { IInterpreterPathService } from '../common/types';
import { IInterpreterService } from '../interpreter/contracts';
import { getUserHomeDir } from '../common/utils/platform';
import { normCasePath } from '../pythonEnvironments/common/externalDependencies';
import {
    describeInterpreter,
    environmentRoot,
    isProjectEnvironment,
    isUnsupportedPython,
    rankInstallations,
    type RankingContext,
} from './interpreterRanking';
import { EnvironmentType, getEnvironmentTypeName, PythonEnvironment, virtualEnvTypes } from '../pythonEnvironments/info';
import { getPythonDiscoveryRootSignature } from './discoveryRootSignature';
import { createApkKernelSpec, isApkBinaryAvailable } from './kernelSpec';
import { PythonLanguageLspFactory } from './pythonLsp';
import type {
    ILanguageInstallationPickerOptions,
    ILanguageRuntimeProvider,
    ILanguageRuntimeSession,
    JupyterKernelSpec,
    LanguageRuntimeMetadata,
    LanguageSessionMode,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
} from './types/supervisor-api';

export const PYTHON_LANGUAGE_ID = 'python';

export interface PythonRuntimeInstallation {
    pythonPath: string;
    displayName?: string;
    envName?: string;
    envPath?: string;
    envType: EnvironmentType;
    sysPrefix?: string;
    version?: string;
    prerelease?: boolean;
    architecture?: string;
}

type PythonRuntimeExtraData = {
    installation: PythonRuntimeInstallation;
};

type InterpreterQuickPickItem = vscode.QuickPickItem & {
    installation?: PythonRuntimeInstallation;
    browse?: boolean;
};

const RUNTIME_SESSION_LOCATION = {
    Workspace: 'workspace' as NonNullable<LanguageRuntimeMetadata['sessionLocation']>,
} as const;

const RUNTIME_STARTUP_BEHAVIOR = {
    Immediate: 'immediate' as NonNullable<LanguageRuntimeMetadata['startupBehavior']>,
    Implicit: 'implicit' as NonNullable<LanguageRuntimeMetadata['startupBehavior']>,
} as const;

const PYTHON_ICON_PATH = ['resources', 'branding', 'python-icon.svg'] as const;
const fileSystemPathUtils = FileSystemPathUtils.withDefaults();

function getPythonIconUri(context: vscode.ExtensionContext): vscode.Uri {
    return vscode.Uri.joinPath(context.extensionUri, ...PYTHON_ICON_PATH);
}

function loadPythonIconBase64(
    context: vscode.ExtensionContext,
    logChannel?: vscode.LogOutputChannel,
): string | undefined {
    try {
        return fs.readFileSync(getPythonIconUri(context).fsPath).toString('base64');
    } catch (error) {
        logChannel?.debug(`[Python Supervisor] Unable to load Python runtime icon: ${error}`);
        return undefined;
    }
}

function comparePaths(left: string, right: string): boolean {
    const normalizedLeft = process.platform === 'win32' ? path.normalize(left).toLowerCase() : path.normalize(left);
    const normalizedRight = process.platform === 'win32' ? path.normalize(right).toLowerCase() : path.normalize(right);
    return normalizedLeft === normalizedRight;
}

function getSourceLabel(envType: EnvironmentType): string {
    return envType.toLowerCase();
}

function getVersionString(interpreter: PythonEnvironment): string | undefined {
    return interpreter.version?.raw ?? interpreter.sysVersion?.split(' ')[0];
}

function getInstallationLabel(installation: PythonRuntimeInstallation): string | undefined {
    const candidate = installation.envName ?? installation.displayName;
    if (candidate && candidate.trim().length > 0) {
        return candidate.trim();
    }

    if (installation.envPath) {
        return path.basename(installation.envPath);
    }

    return undefined;
}

export function isPythonRuntimeCacheable(
    installation: PythonRuntimeInstallation,
    workspaceFolderPaths: readonly string[],
): boolean {
    if (!installation.pythonPath) {
        return false;
    }
    if (virtualEnvTypes.includes(installation.envType) || installation.envType === EnvironmentType.ActiveState) {
        return false;
    }
    if (path.normalize(installation.pythonPath).includes(`${path.sep}shims${path.sep}`)) {
        return false;
    }
    return !isProjectEnvironment(installation, workspaceFolderPaths);
}

export class PythonRuntimeProvider implements ILanguageRuntimeProvider<PythonRuntimeInstallation> {
    readonly extensionId = 'ms-python.python';
    readonly languageId = PYTHON_LANGUAGE_ID;
    readonly languageName = 'Python';
    readonly lspFactory = new PythonLanguageLspFactory();
    readonly workspaceRecommendationBehavior = RUNTIME_STARTUP_BEHAVIOR.Immediate;

    private _activeInterpreterPath: string | undefined;
    private readonly _onDidDiscoverInstallation = new vscode.EventEmitter<PythonRuntimeInstallation>();
    readonly onDidDiscoverInstallation = this._onDidDiscoverInstallation.event;
    private readonly _removed = new vscode.EventEmitter<{ runtimeId: string }>();
    readonly onDidRemoveRuntime = this._removed.event;

    constructor(
        private readonly _extensionContext: vscode.ExtensionContext,
        private readonly interpreterService: IInterpreterService,
        private readonly interpreterPathService?: IInterpreterPathService,
    ) {}

    reportDiscoveredInstallation(installation: PythonRuntimeInstallation): void {
        this._onDidDiscoverInstallation.fire(installation);
    }

    reportRemovedInterpreter(interpreter: PythonEnvironment): void {
        const installation = this.installationFromEnvironment(interpreter);
        if (this.isActiveInstallation(installation)) {
            this._activeInterpreterPath = undefined;
        }
        this._removed.fire({ runtimeId: this.createRuntimeId(installation) });
    }

    recommendInstallation(installations: readonly PythonRuntimeInstallation[]): PythonRuntimeInstallation | undefined {
        return rankInstallations(installations, this.rankingContext()).find(entry => entry.eligible)?.item;
    }

    async *discoverInstallations(logChannel: vscode.LogOutputChannel): AsyncGenerator<PythonRuntimeInstallation> {
        if (!isApkBinaryAvailable(this._extensionContext, logChannel)) {
            return;
        }
        await this.triggerInterpreterRefresh(logChannel);
        for (const entry of rankInstallations(this.listInstallations(), this.rankingContext())) {
            yield entry.item;
        }
    }

    async resolveInitialInstallation(
        logChannel: vscode.LogOutputChannel,
    ): Promise<PythonRuntimeInstallation | undefined> {
        if (!isApkBinaryAvailable(this._extensionContext, logChannel)) {
            return undefined;
        }
        await this.triggerInterpreterRefresh(logChannel);
        const active = await this.interpreterService.getActiveInterpreter(this.getPrimaryWorkspaceUri());
        return this.recommendInstallation(this.listInstallations(active));
    }

    async resolveActiveInstallation(
        logChannel: vscode.LogOutputChannel,
        resource?: vscode.Uri,
    ): Promise<PythonRuntimeInstallation | undefined> {
        await this.triggerInterpreterRefresh(logChannel, resource);
        const activeInterpreter = await this.interpreterService.getActiveInterpreter(resource);
        return activeInterpreter ? this.installationFromEnvironment(activeInterpreter) : undefined;
    }

    async promptForInstallation(
        logChannel: vscode.LogOutputChannel,
        options: ILanguageInstallationPickerOptions = {},
    ): Promise<PythonRuntimeInstallation | undefined> {
        if (!isApkBinaryAvailable(this._extensionContext, logChannel)) {
            void vscode.window.showErrorMessage(
                'The APK kernel binary is unavailable or failed integrity validation. Python runtimes are disabled.',
            );
            return undefined;
        }
        await this.triggerInterpreterRefresh(logChannel);
        const preselectedPath = options.preselectRuntimePath;
        const ranked = rankInstallations(this.listInstallations(), this.rankingContext());
        const items: InterpreterQuickPickItem[] = ranked.filter(entry => !entry.hidden).map(({ item: installation }) => {
            const { label, description, unsupported } = this.getRuntimePickerInfo(installation);
            return {
                label,
                iconPath: this.getRuntimeIconPath(installation),
                description: unsupported ? vscode.l10n.t('{0} · Unsupported', description) : description,
                detail: installation.pythonPath,
                picked: preselectedPath ? comparePaths(installation.pythonPath, preselectedPath) : false,
                installation,
            };
        });

        if (options.allowBrowse !== false) {
            items.push({
                label: 'Browse for interpreter...',
                description: 'Select a Python executable manually',
                browse: true,
            });
        }

        const selection = await vscode.window.showQuickPick(items, {
            ignoreFocusOut: true,
            matchOnDescription: true,
            matchOnDetail: true,
            placeHolder: options.placeHolder ?? 'Select a Python interpreter for the supervisor runtime',
            title: options.title,
        });
        if (!selection) {
            return undefined;
        }

        if (selection.browse) {
            return this.browseForInstallation();
        }

        return selection.installation;
    }

    formatRuntimeName(installation: PythonRuntimeInstallation): string {
        return `Python ${this.getRuntimeShortName(installation)}`;
    }

    getRuntimePickerInfo(installation: PythonRuntimeInstallation) {
        const tool = getEnvironmentTypeName(installation.envType);
        const name = installation.envName?.trim() || (tool ? path.basename(environmentRoot(installation)) : undefined);
        const environment = [tool, name !== installation.version ? name : undefined].filter(Boolean).join(': ');
        const version = installation.version ? `Python ${installation.version}` : 'Python';
        const { project, configured, activated, active, hidden } = describeInterpreter(installation, this.rankingContext());
        const recommendationReason = configured ? vscode.l10n.t('Configured interpreter')
            : activated ? vscode.l10n.t('Activated environment')
            : project ? vscode.l10n.t('Project environment')
            : active ? vscode.l10n.t('Selected Python interpreter')
            : undefined;
        return {
            label: environment || version,
            description: environment ? version : this.getRuntimeSource(installation),
            group: project ? vscode.l10n.t('Project environments') : vscode.l10n.t('Global environments'),
            recommendationReason,
            hidden,
            unsupported: isUnsupportedPython(installation.version),
        };
    }

    getRuntimeIconPath(_installation: PythonRuntimeInstallation): vscode.IconPath {
        return getPythonIconUri(this._extensionContext);
    }

    getRuntimePath(installation: PythonRuntimeInstallation): string {
        return installation.pythonPath;
    }

    getRuntimeSource(installation: PythonRuntimeInstallation): string {
        return getSourceLabel(installation.envType);
    }

    createRuntimeMetadata(
        _context: vscode.ExtensionContext,
        installation: PythonRuntimeInstallation,
        logChannel?: vscode.LogOutputChannel,
    ): LanguageRuntimeMetadata {
        const runtimeShortName = this.getRuntimeShortName(installation);
        const pinned = this.isWorkspacePinned(installation);
        return {
            runtimeId: this.createRuntimeId(installation),
            extensionId: this.extensionId,
            runtimeName: `Python ${runtimeShortName}`,
            runtimeShortName,
            runtimePath: installation.pythonPath,
            runtimeDisplayPath: fileSystemPathUtils.getDisplayName(installation.pythonPath),
            runtimeVersion: this.getExtensionVersion(),
            runtimeSource: this.getRuntimeSource(installation),
            languageId: this.languageId,
            languageName: this.languageName,
            languageVersion: installation.version ?? '0.0.0',
            base64EncodedIconSvg: loadPythonIconBase64(this._extensionContext, logChannel),
            startupBehavior: RUNTIME_STARTUP_BEHAVIOR.Implicit,
            sessionLocation: RUNTIME_SESSION_LOCATION.Workspace,
            workspacePinned: pinned,
            cacheable: !pinned && isPythonRuntimeCacheable(
                installation,
                (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
            ),
            extraRuntimeData: {
                installation,
            } as PythonRuntimeExtraData,
        };
    }

    createKernelSpec(
        context: vscode.ExtensionContext,
        installation: PythonRuntimeInstallation,
        sessionMode: LanguageSessionMode,
        logChannel: vscode.LogOutputChannel,
    ): Promise<JupyterKernelSpec> {
        return createApkKernelSpec(context, installation, sessionMode, logChannel);
    }

    restoreInstallationFromMetadata(metadata: LanguageRuntimeMetadata): PythonRuntimeInstallation | undefined {
        const extraRuntimeData = metadata.extraRuntimeData as PythonRuntimeExtraData | undefined;
        if (extraRuntimeData?.installation?.pythonPath) {
            return extraRuntimeData.installation;
        }

        if (!metadata.runtimePath) {
            return undefined;
        }

        return {
            pythonPath: metadata.runtimePath,
            envType: EnvironmentType.Unknown,
            version: metadata.languageVersion,
        };
    }

    async setWorkingDirectory(session: ILanguageRuntimeSession, workingDirectory: string): Promise<void> {
        await session.executeAndWait(
            [
                'import os as _vscode_python_os',
                `_vscode_python_os.chdir(${JSON.stringify(workingDirectory)})`,
                'del _vscode_python_os',
            ].join('\n'),
            {
                mode: 'silent' as RuntimeCodeExecutionMode,
                errorBehavior: 'stop' as RuntimeErrorBehavior,
                attribution: { source: 'python.supervisor.setWorkingDirectory' },
            },
        );
    }

    async validateMetadata(metadata: LanguageRuntimeMetadata): Promise<LanguageRuntimeMetadata> {
        if (!isApkBinaryAvailable(this._extensionContext)) {
            throw new Error('The APK kernel binary is unavailable or failed integrity validation.');
        }
        const installation = this.restoreInstallationFromMetadata(metadata);
        if (!installation) {
            throw new Error('Python supervisor metadata is missing interpreter details.');
        }
        if (!fs.existsSync(installation.pythonPath)) {
            throw new Error(`Python interpreter does not exist: ${installation.pythonPath}`);
        }

        const pinned = this.isWorkspacePinned(installation);
        return {
            ...metadata,
            workspacePinned: pinned,
            cacheable: pinned ? false : metadata.cacheable,
            startupBehavior: metadata.startupBehavior === RUNTIME_STARTUP_BEHAVIOR.Immediate
                ? RUNTIME_STARTUP_BEHAVIOR.Implicit
                : metadata.startupBehavior,
        };
    }

    async pinnedWorkspaceRuntime(): Promise<LanguageRuntimeMetadata | undefined> {
        const pinnedPath = this.getWorkspaceInterpreterPath();
        if (!pinnedPath || !fs.existsSync(pinnedPath) || !isApkBinaryAvailable(this._extensionContext)) {
            return undefined;
        }

        // Resolve only the selected interpreter while Supervisor waits to restore an affiliation.
        const interpreter = await this.interpreterService.getInterpreterDetails(
            pinnedPath,
            this.getPrimaryWorkspaceUri(),
        );
        if (!interpreter) {
            return undefined;
        }
        const installation = this.installationFromEnvironment(interpreter);
        const metadata = this.createRuntimeMetadata(this._extensionContext, installation);
        return metadata.workspacePinned ? metadata : undefined;
    }

    async shouldRecommendForWorkspace(): Promise<boolean> {
        const globs = ['**/*.py', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', '.venv', '.conda'];
        const glob = `{${globs.join(',')}}`;
        return (await vscode.workspace.findFiles(glob, '**/node_modules/**', 1)).length > 0;
    }

    getDiscoveryRootSignature() {
        return getPythonDiscoveryRootSignature();
    }

    getSessionIdPrefix(): string {
        return 'py';
    }

    installationFromEnvironment(interpreter: PythonEnvironment): PythonRuntimeInstallation {
        const release = interpreter.version?.prerelease?.[0];
        return {
            pythonPath: interpreter.path,
            displayName: interpreter.displayName,
            envName: interpreter.envName,
            envPath: interpreter.envPath,
            envType: interpreter.envType,
            sysPrefix: interpreter.sysPrefix,
            version: getVersionString(interpreter),
            prerelease: !!release && release !== 'final',
            architecture: String(interpreter.architecture),
        };
    }

    isActiveInstallation(installation: PythonRuntimeInstallation): boolean {
        return !!this._activeInterpreterPath && comparePaths(installation.pythonPath, this._activeInterpreterPath);
    }

    async triggerInterpreterRefresh(logChannel: vscode.LogOutputChannel, resource?: vscode.Uri): Promise<void> {
        try {
            // Match positron-python's discovery barrier: triggerRefresh() starts PET
            // discovery, or joins the refresh already started during activation.
            await this.interpreterService.triggerRefresh();
        } catch (error) {
            logChannel.warn(`[Python Supervisor] Failed to refresh interpreters: ${error}`);
        }

        try {
            // Keep display/configuration state synchronized after PET has finished.
            // InterpreterService.refresh() is not itself a discovery trigger.
            await this.interpreterService.refresh(resource);
            const activeInterpreter = await this.interpreterService.getActiveInterpreter(
                resource ?? this.getPrimaryWorkspaceUri(),
            );
            this._activeInterpreterPath = activeInterpreter?.path;
        } catch (error) {
            logChannel.warn(`[Python Supervisor] Failed to resolve active interpreter: ${error}`);
        }
    }

    private async browseForInstallation(): Promise<PythonRuntimeInstallation | undefined> {
        const selection = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: process.platform === 'win32' ? { Python: ['exe'] } : undefined,
            openLabel: 'Use Interpreter',
            title: 'Select Python interpreter',
        });
        const interpreterUri = selection?.[0];
        if (!interpreterUri) {
            return undefined;
        }

        const interpreter = await this.interpreterService.getInterpreterDetails(
            interpreterUri.fsPath,
            this.getPrimaryWorkspaceUri(),
        );
        return interpreter ? this.installationFromEnvironment(interpreter) : undefined;
    }

    private createRuntimeId(installation: PythonRuntimeInstallation): string {
        const digest = crypto.createHash('sha256');
        digest.update(installation.pythonPath);
        digest.update(installation.version ?? '');
        return digest.digest('hex').substring(0, 32);
    }

    private getExtensionVersion(): string {
        const packageJson = this._extensionContext.extension.packageJSON as { version?: string } | undefined;
        return packageJson?.version ?? '0.0.1';
    }

    private getRuntimeShortName(installation: PythonRuntimeInstallation): string {
        const parts = [installation.version ?? 'Unknown'];
        const sourceLabel = getSourceLabel(installation.envType);
        const installationLabel = getInstallationLabel(installation);
        if (sourceLabel || installationLabel) {
            const suffix =
                installationLabel && installationLabel !== installation.version
                    ? `${sourceLabel}: ${installationLabel}`
                    : sourceLabel;
            parts.push(`(${suffix})`);
        }
        return parts.join(' ');
    }

    private getWorkspaceInterpreterPath(): string | undefined {
        const resource = this.getPrimaryWorkspaceUri();
        if (!resource || !this.interpreterPathService) {
            return undefined;
        }
        // Stored workspace selections take precedence over python.defaultInterpreterPath.
        const settings = this.interpreterPathService.inspect(resource);
        if (!settings.workspaceFolderValue && !settings.workspaceValue) {
            return undefined;
        }
        const selected = this.interpreterPathService.get(resource);
        return path.isAbsolute(selected) ? selected : undefined;
    }

    private isWorkspacePinned(installation: PythonRuntimeInstallation): boolean {
        const selected = this.getWorkspaceInterpreterPath();
        if (!selected || isUnsupportedPython(installation.version)) {
            return false;
        }
        return comparePaths(selected, installation.pythonPath) || comparePaths(selected, environmentRoot(installation));
    }

    private getPrimaryWorkspaceUri(): vscode.Uri | undefined {
        return vscode.workspace.workspaceFolders?.[0]?.uri;
    }

    private rankingContext(): RankingContext {
        const resource = this.getPrimaryWorkspaceUri();
        const config = vscode.workspace.getConfiguration('python', resource);
        const home = getUserHomeDir();
        const configured = this.interpreterPathService?.get(resource);
        const roots = [
            config.get<string>('venvPath'),
            process.env.WORKON_HOME,
            process.env.PYENV_ROOT,
            ...(process.env.CONDA_ENVS_PATH ?? '').split(path.delimiter),
        ];
        if (home) {
            roots.push(path.join(home, '.pyenv'), path.join(home, '.virtualenvs'));
            for (const folder of config.get<string[]>('venvFolders') ?? []) {
                roots.push(path.resolve(home, folder));
            }
        }
        return {
            folders: (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
            home,
            configured: configured && path.isAbsolute(configured) ? configured : undefined,
            activated: process.env.VIRTUAL_ENV || process.env.CONDA_PREFIX,
            active: this._activeInterpreterPath,
            searchPath: (process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
            sharedRoots: roots.filter((root): root is string => !!root && path.isAbsolute(root)),
        };
    }

    private listInstallations(active?: PythonEnvironment): PythonRuntimeInstallation[] {
        const interpreters = this.interpreterService.getInterpreters(this.getPrimaryWorkspaceUri());
        const unique = new Map<string, PythonRuntimeInstallation>();
        for (const interpreter of active ? [...interpreters, active] : interpreters) {
            if (interpreter.path) {
                unique.set(normCasePath(interpreter.path), this.installationFromEnvironment(interpreter));
            }
        }
        return Array.from(unique.values());
    }
}
