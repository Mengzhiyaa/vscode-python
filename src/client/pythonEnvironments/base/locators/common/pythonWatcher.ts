// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { Disposable, Event, EventEmitter, GlobPattern, RelativePattern, Uri, WorkspaceFolder } from 'vscode';
import { createFileSystemWatcher, getWorkspaceFolder } from '../../../../common/vscodeApis/workspaceApis';
import { isWindows } from '../../../../common/utils/platform';
import { arePathsSame, pathExists } from '../../../common/externalDependencies';
import { sleep } from '../../../../common/utils/async';
import { FileChangeType } from '../../../../common/platform/fileSystemWatcher';

export interface PythonWorkspaceEnvEvent {
    type: FileChangeType;
    workspaceFolder: WorkspaceFolder;
    executable: string;
}

export interface PythonGlobalEnvEvent {
    type: FileChangeType;
    uri: Uri;
}

export interface PythonWatcher extends Disposable {
    watchWorkspace(wf: WorkspaceFolder): void;
    unwatchWorkspace(wf: WorkspaceFolder): void;
    onDidWorkspaceEnvChanged: Event<PythonWorkspaceEnvEvent>;

    watchPath(uri: Uri, pattern?: string): void;
    unwatchPath(uri: Uri): void;
    onDidGlobalEnvChanged: Event<PythonGlobalEnvEvent>;
}

/*
 * The pattern to search for python executables in the workspace.
 * project
 * ├── python or python.exe  <--- This is what we are looking for.
 * ├── .conda
 * │   └── python or python.exe <--- This is what we are looking for.
 * └── .venv
 * │   └── Scripts or bin
 * │       └── python or python.exe <--- This is what we are looking for.
 */
const WORKSPACE_PATTERN = isWindows() ? '**/python.exe' : '**/python';

// A directory rename or recursive deletion may produce only one event. Also
// handle Linux creating the executable before the new folder is watched.
const environmentFolders = '{*,*/*,**/.venv,**/venv,**/.conda,**/.virtualenv,**/.pixi/envs/*}';

async function findEnvironmentPython(folder: string): Promise<string | undefined> {
    const executable = path.join(folder, 'bin', 'python');
    for (let attempt = 0; attempt < 10; attempt++) {
        if (await pathExists(executable)) {
            return executable;
        }
        if (!(await pathExists(path.join(folder, 'pyvenv.cfg')))) {
            return undefined;
        }
        await sleep(200);
    }
    return undefined;
}

class PythonWatcherImpl implements PythonWatcher {
    private disposables: Disposable[] = [];

    private readonly _onDidWorkspaceEnvChanged = new EventEmitter<PythonWorkspaceEnvEvent>();

    private readonly _onDidGlobalEnvChanged = new EventEmitter<PythonGlobalEnvEvent>();

    private readonly _disposeMap: Map<string, Disposable> = new Map<string, Disposable>();

    constructor() {
        this.disposables.push(this._onDidWorkspaceEnvChanged, this._onDidGlobalEnvChanged);
    }

    onDidGlobalEnvChanged: Event<PythonGlobalEnvEvent> = this._onDidGlobalEnvChanged.event;

    onDidWorkspaceEnvChanged: Event<PythonWorkspaceEnvEvent> = this._onDidWorkspaceEnvChanged.event;

    watchWorkspace(wf: WorkspaceFolder): void {
        if (this._disposeMap.has(wf.uri.fsPath)) {
            const disposer = this._disposeMap.get(wf.uri.fsPath);
            disposer?.dispose();
        }

        const disposables: Disposable[] = [];
        const watcher = createFileSystemWatcher(new RelativePattern(wf, WORKSPACE_PATTERN));
        disposables.push(
            watcher,
            watcher.onDidChange((uri) => {
                this.fireWorkspaceEvent(FileChangeType.Changed, wf, uri);
            }),
            watcher.onDidCreate((uri) => {
                this.fireWorkspaceEvent(FileChangeType.Created, wf, uri);
            }),
            watcher.onDidDelete((uri) => {
                this.fireWorkspaceEvent(FileChangeType.Deleted, wf, uri);
            }),
        );

        const folders = createFileSystemWatcher(
            new RelativePattern(wf, environmentFolders),
            process.platform !== 'linux',
            true,
            false,
        );
        let disposed = false;
        disposables.push(
            folders,
            folders.onDidDelete(uri => this.fireWorkspaceEvent(FileChangeType.Deleted, wf, uri)),
            folders.onDidCreate(async uri => {
                const executable = await findEnvironmentPython(uri.fsPath);
                if (executable && !disposed) {
                    this.fireWorkspaceEvent(FileChangeType.Created, wf, Uri.file(executable));
                }
            }),
        );

        const disposable = {
            dispose: () => {
                disposed = true;
                disposables.forEach((d) => d.dispose());
                this._disposeMap.delete(wf.uri.fsPath);
            },
        };
        this._disposeMap.set(wf.uri.fsPath, disposable);
    }

    unwatchWorkspace(wf: WorkspaceFolder): void {
        const disposable = this._disposeMap.get(wf.uri.fsPath);
        disposable?.dispose();
    }

    private fireWorkspaceEvent(type: FileChangeType, wf: WorkspaceFolder, uri: Uri) {
        const uriWorkspace = getWorkspaceFolder(uri);
        if (uriWorkspace && arePathsSame(uriWorkspace.uri.fsPath, wf.uri.fsPath)) {
            this._onDidWorkspaceEnvChanged.fire({ type, workspaceFolder: wf, executable: uri.fsPath });
        }
    }

    watchPath(uri: Uri, pattern?: string): void {
        if (this._disposeMap.has(uri.fsPath)) {
            const disposer = this._disposeMap.get(uri.fsPath);
            disposer?.dispose();
        }

        const glob: GlobPattern = pattern ? new RelativePattern(uri, pattern) : uri.fsPath;
        const disposables: Disposable[] = [];
        const watcher = createFileSystemWatcher(glob);
        disposables.push(
            watcher,
            watcher.onDidChange(() => {
                this._onDidGlobalEnvChanged.fire({ type: FileChangeType.Changed, uri });
            }),
            watcher.onDidCreate(() => {
                this._onDidGlobalEnvChanged.fire({ type: FileChangeType.Created, uri });
            }),
            watcher.onDidDelete(() => {
                this._onDidGlobalEnvChanged.fire({ type: FileChangeType.Deleted, uri });
            }),
        );

        const disposable = {
            dispose: () => {
                disposables.forEach((d) => d.dispose());
                this._disposeMap.delete(uri.fsPath);
            },
        };
        this._disposeMap.set(uri.fsPath, disposable);
    }

    unwatchPath(uri: Uri): void {
        const disposable = this._disposeMap.get(uri.fsPath);
        disposable?.dispose();
    }

    dispose() {
        this.disposables.forEach((d) => d.dispose());
        this._disposeMap.forEach((d) => d.dispose());
    }
}

export function createPythonWatcher(): PythonWatcher {
    return new PythonWatcherImpl();
}
