import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Commands } from '../common/constants';
import { FileSystemPathUtils } from '../common/platform/fs-paths';
import type { IInterpreterPathService } from '../common/types';
import { useEnvExtension } from '../envExt/api.internal';
import { IInterpreterService } from '../interpreter/contracts';
import { hasPrefixCondaEnv, hasVenv } from '../pythonEnvironments/creation/common/commonUtils';
import type { CreateEnvironmentResult } from '../pythonEnvironments/creation/proposed.createEnvApis';
import { isParentPath } from '../pythonEnvironments/common/externalDependencies';
import { EnvironmentType, PythonEnvironment, virtualEnvTypes } from '../pythonEnvironments/info';
import { getPythonDiscoveryRootSignature } from './discoveryRootSignature';
import { createInterpreterRanking, InterpreterPickerGroup } from './interpreterRanking';
import { createApkKernelSpec, isApkBinaryAvailable, resolveApkBinaryPath } from './kernelSpec';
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
    architecture?: string;
    preferredForStartup?: boolean;
}

type PythonRuntimeExtraData = {
    installation: PythonRuntimeInstallation;
};

type InterpreterQuickPickItem = vscode.QuickPickItem & {
    installation?: PythonRuntimeInstallation;
    action?: 'browse' | 'create';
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
    return !workspaceFolderPaths.some(folder =>
        folder && (
            isParentPath(installation.pythonPath, folder) ||
            !!installation.envPath && isParentPath(installation.envPath, folder)
        ),
    );
}

export class PythonRuntimeProvider implements ILanguageRuntimeProvider<PythonRuntimeInstallation> {
    readonly extensionId = 'ms-python.python';
    readonly languageId = PYTHON_LANGUAGE_ID;
    readonly languageName = 'Python';
    readonly lspFactory = new PythonLanguageLspFactory();

    private _activeInterpreterPath: string | undefined;
    private readonly _onDidDiscoverInstallation = new vscode.EventEmitter<PythonRuntimeInstallation>();
    readonly onDidDiscoverInstallation = this._onDidDiscoverInstallation.event;
    private readonly _onDidRemoveRuntime = new vscode.EventEmitter<{ runtimeId: string }>();
    readonly onDidRemoveRuntime = this._onDidRemoveRuntime.event;
    private readonly _runtimeIdsByPath = new Map<string, string>();

    constructor(
        private readonly _extensionContext: vscode.ExtensionContext,
        private readonly interpreterService: IInterpreterService,
        private readonly interpreterPathService?: IInterpreterPathService,
    ) {}

    reportDiscoveredInstallation(installation: PythonRuntimeInstallation): void {
        this._onDidDiscoverInstallation.fire(installation);
    }

    removeRuntimeForPath(pythonPath: string): void {
        const key = this.runtimePathKey(pythonPath);
        const runtimeId = this._runtimeIdsByPath.get(key);
        if (!runtimeId) { return; }
        this._runtimeIdsByPath.delete(key);
        this._onDidRemoveRuntime.fire({ runtimeId });
    }

    private runtimePathKey(pythonPath: string): string {
        const normalized = path.normalize(pythonPath);
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    }

    async *discoverInstallations(logChannel: vscode.LogOutputChannel): AsyncGenerator<PythonRuntimeInstallation> {
        const binary = this.resolveBinaryForDiscovery(logChannel);
        if (!binary) {
            return;
        }
        const resource = this.getPrimaryWorkspaceUri();
        const active = await this.triggerInterpreterRefresh(logChannel, resource);
        const ranking = this.getInterpreterRanking(resource, this.getExplicitPath(resource, active?.path), binary);
        const interpreters = this.listInterpreterEnvironments(ranking, resource, active);
        const preferred = interpreters.find(ranking.canRecommend);
        for (const interpreter of interpreters) {
            yield {
                ...this.installationFromEnvironment(interpreter),
                preferredForStartup: !!active && interpreter === preferred,
            };
        }
    }

    async resolveInitialInstallation(
        logChannel: vscode.LogOutputChannel,
    ): Promise<PythonRuntimeInstallation | undefined> {
        return this.resolveRecommendedInstallation(logChannel);
    }

    async resolveRecommendedInstallation(
        logChannel: vscode.LogOutputChannel,
        resource = this.getPrimaryWorkspaceUri(),
    ): Promise<PythonRuntimeInstallation | undefined> {
        const binary = this.resolveBinaryForDiscovery(logChannel);
        if (!binary) {
            return undefined;
        }
        const active = await this.triggerInterpreterRefresh(logChannel, resource);
        const ranking = this.getInterpreterRanking(resource, this.getExplicitPath(resource, active?.path), binary);
        const preferred = this.listInterpreterEnvironments(ranking, resource, active).find(ranking.canRecommend);
        return preferred ? { ...this.installationFromEnvironment(preferred), preferredForStartup: !!active } : undefined;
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
        const binary = this.resolveBinaryForDiscovery(logChannel);
        if (!binary) {
            void vscode.window.showErrorMessage(
                'The APK kernel binary is unavailable or failed integrity validation. Python runtimes are disabled.',
            );
            return undefined;
        }
        const resource = this.getPrimaryWorkspaceUri();
        const active = await this.triggerInterpreterRefresh(logChannel, resource);
        const preselectedPath = options.preselectRuntimePath;
        const ranking = this.getInterpreterRanking(
            resource,
            preselectedPath ?? this.getExplicitPath(resource, active?.path),
            binary,
        );
        const interpreters = this.listInterpreterEnvironments(ranking, resource, active);
        const suggestedPath = preselectedPath ?? interpreters.find(ranking.canRecommend)?.path;
        const groups = new Map<InterpreterPickerGroup | 'suggested', InterpreterQuickPickItem[]>();
        for (const interpreter of interpreters) {
            const installation = this.installationFromEnvironment(interpreter);
            const sourceLabel = getSourceLabel(installation.envType);
            const version = installation.version ?? 'Unknown';
            const label = installation.envName ?? installation.displayName ?? path.basename(installation.pythonPath);
            const group = ranking.group(interpreter);
            const suggested =
                group !== 'unsupported' && !!suggestedPath && comparePaths(installation.pythonPath, suggestedPath);
            const section = suggested ? 'suggested' : group;
            const description =
                suggested && group === 'project'
                    ? vscode.l10n.t('Project environment')
                    : suggested && active?.path && comparePaths(installation.pythonPath, active.path)
                      ? vscode.l10n.t('Active interpreter')
                      : undefined;
            const entries = groups.get(section) ?? [];
            entries.push({
                label,
                iconPath: this.getRuntimeIconPath(installation),
                description: [version, sourceLabel, description].filter(Boolean).join(' • '),
                detail: installation.pythonPath,
                installation,
            });
            groups.set(section, entries);
        }
        const sections = [
            ['suggested', vscode.l10n.t('Suggested')],
            ['project', vscode.l10n.t('Project Environments')],
            ['named', vscode.l10n.t('Global Environments')],
            ['other', vscode.l10n.t('Python Installations')],
            ['unsupported', vscode.l10n.t('Unsupported Versions')],
        ] as const;
        const items: InterpreterQuickPickItem[] = [];
        for (const [group, label] of sections) {
            const entries = groups.get(group);
            if (entries?.length) {
                items.push({ label, kind: vscode.QuickPickItemKind.Separator }, ...entries);
            }
        }

        const workspace = vscode.workspace.workspaceFolders?.[0];
        if (
            options.allowBrowse !== false &&
            workspace?.uri.scheme === 'file' &&
            vscode.workspace.isTrusted &&
            !interpreters.some((interpreter) => {
                const group = ranking.group(interpreter);
                return group === 'project' || group === 'named';
            }) &&
            !(await hasVenv(workspace)) &&
            !(await hasPrefixCondaEnv(workspace)) &&
            (await this.shouldSuggestEnvironmentCreation(workspace).catch(() => false))
        ) {
            items.push({ label: vscode.l10n.t('Create Python Environment…'), action: 'create' });
        }

        if (options.allowBrowse !== false) {
            items.push({
                label: 'Browse for interpreter...',
                description: 'Select a Python executable manually',
                action: 'browse',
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

        if (selection.action === 'browse') {
            return this.browseForInstallation();
        }
        if (selection.action === 'create' && workspace) {
            const created = await vscode.commands.executeCommand<CreateEnvironmentResult>(Commands.Create_Environment, {
                workspaceFolder: workspace,
                selectEnvironment: false,
            });
            const interpreter = created?.path
                ? await this.interpreterService.getInterpreterDetails(created.path, workspace.uri)
                : undefined;
            return interpreter ? this.installationFromEnvironment(interpreter) : undefined;
        }

        return selection.installation;
    }

    formatRuntimeName(installation: PythonRuntimeInstallation): string {
        return `Python ${this.getRuntimeShortName(installation)}`;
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
        logChannel: vscode.LogOutputChannel,
    ): LanguageRuntimeMetadata {
        const runtimeShortName = this.getRuntimeShortName(installation);
        this._runtimeIdsByPath.set(this.runtimePathKey(installation.pythonPath), this.createRuntimeId(installation));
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
            startupBehavior: (installation.preferredForStartup ?? this.isActiveInstallation(installation))
                ? RUNTIME_STARTUP_BEHAVIOR.Immediate
                : RUNTIME_STARTUP_BEHAVIOR.Implicit,
            sessionLocation: RUNTIME_SESSION_LOCATION.Workspace,
            cacheable: isPythonRuntimeCacheable(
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
        const pythonPath = extraRuntimeData?.installation?.pythonPath ?? metadata.runtimePath;
        if (pythonPath) {
            const key = this.runtimePathKey(pythonPath);
            if (!this._runtimeIdsByPath.has(key)) { this._runtimeIdsByPath.set(key, metadata.runtimeId); }
        }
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

        return metadata;
    }

    async shouldRecommendForWorkspace(): Promise<boolean> {
        const globs = ['**/*.py', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', '.venv', '.conda'];
        const glob = `{${globs.join(',')}}`;
        return (await vscode.workspace.findFiles(glob, '**/node_modules/**', 1)).length > 0;
    }

    private async shouldSuggestEnvironmentCreation(workspace: vscode.WorkspaceFolder): Promise<boolean> {
        const projectFiles = new vscode.RelativePattern(
            workspace,
            '{**/*.py,pyproject.toml,requirements.txt,setup.py,Pipfile,uv.lock}',
        );
        const exclude = '**/{.git,.venv,.conda,node_modules}/**';
        if ((await vscode.workspace.findFiles(projectFiles, exclude, 1)).length > 0) {
            return true;
        }
        const contents = new vscode.RelativePattern(workspace, '**/*');
        return (await vscode.workspace.findFiles(contents, exclude, 1)).length === 0;
    }

    getDiscoveryRootSignature() {
        return getPythonDiscoveryRootSignature();
    }

    getSessionIdPrefix(): string {
        return 'py';
    }

    installationFromEnvironment(interpreter: PythonEnvironment): PythonRuntimeInstallation {
        return {
            pythonPath: interpreter.path,
            displayName: interpreter.displayName,
            envName: interpreter.envName,
            envPath: interpreter.envPath,
            envType: interpreter.envType,
            sysPrefix: interpreter.sysPrefix,
            version: getVersionString(interpreter),
            architecture: String(interpreter.architecture),
        };
    }

    isActiveInstallation(installation: PythonRuntimeInstallation): boolean {
        return !!this._activeInterpreterPath && comparePaths(installation.pythonPath, this._activeInterpreterPath);
    }

    async triggerInterpreterRefresh(
        logChannel: vscode.LogOutputChannel,
        resource?: vscode.Uri,
    ): Promise<PythonEnvironment | undefined> {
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
            return activeInterpreter;
        } catch (error) {
            logChannel.warn(`[Python Supervisor] Failed to resolve active interpreter: ${error}`);
            return undefined;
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

    private getPrimaryWorkspaceUri(): vscode.Uri | undefined {
        return vscode.workspace.workspaceFolders?.[0]?.uri;
    }

    shouldDiscoverInterpreter(interpreter: PythonEnvironment): boolean {
        if (this._runtimeIdsByPath.has(this.runtimePathKey(interpreter.path))) {
            return true;
        }
        const resource = this.getPrimaryWorkspaceUri();
        const explicit = this.getExplicitPath(resource, this._activeInterpreterPath);
        return this.getInterpreterRanking(resource, explicit).isVisible(interpreter);
    }

    private getExplicitPath(resource: vscode.Uri | undefined, activePath: string | undefined): string | undefined {
        const configured = this.interpreterPathService?.get(resource);
        const activated = [process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX].some(
            (prefix) => prefix && activePath && isParentPath(activePath, prefix),
        );
        if (!this.interpreterPathService || useEnvExtension() || activated || (configured && configured !== 'python')) {
            return activePath ?? configured;
        }
        return undefined;
    }

    private resolveBinaryForDiscovery(logChannel: vscode.LogOutputChannel): string | undefined {
        try {
            return resolveApkBinaryPath(this._extensionContext, logChannel);
        } catch (error) {
            logChannel.error(`[Python Supervisor] APK is unavailable; Python runtime discovery is disabled: ${error}`);
            return undefined;
        }
    }

    private getInterpreterRanking(resource?: vscode.Uri, explicitPath?: string, binary?: string) {
        const workspacePaths = (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);
        const primaryWorkspacePath = resource
            ? vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath ?? workspacePaths[0]
            : workspacePaths[0];
        const bundledApk =
            binary &&
            comparePaths(path.dirname(binary), path.join(this._extensionContext.extensionPath, 'resources', 'apk'));
        const apkVersion = this._extensionContext.extension?.packageJSON?.positron?.binaryDependencies?.apk;
        // A locally built APK can have newer Python support while reporting the last release version.
        const maximumMinor = bundledApk && apkVersion === '0.1.2' ? 14 : undefined;
        return createInterpreterRanking({ workspacePaths, primaryWorkspacePath, explicitPath, maximumMinor });
    }

    private listInterpreterEnvironments(
        ranking: ReturnType<typeof createInterpreterRanking>,
        resource: vscode.Uri | undefined,
        active: PythonEnvironment | undefined,
    ): PythonEnvironment[] {
        const interpreters = this.interpreterService.getInterpreters(resource);
        const unique = new Map<string, PythonEnvironment>();
        for (const interpreter of interpreters) {
            if (ranking.isVisible(interpreter)) {
                unique.set(this.runtimePathKey(interpreter.path), interpreter);
            }
        }
        if (active && ranking.isVisible(active)) {
            unique.set(this.runtimePathKey(active.path), active);
        }
        return Array.from(unique.values()).sort(ranking.compare);
    }
}
