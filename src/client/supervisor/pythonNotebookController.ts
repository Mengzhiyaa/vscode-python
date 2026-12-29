import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { PythonConsoleRuntimeRouter } from './pythonConsoleRuntimeRouter';
import { PythonRuntimeInstallation, PYTHON_LANGUAGE_ID } from './runtimeProvider';
import type {
    ILanguageContributionServices,
    ILanguageRuntimeSession,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
    RuntimeErrorMessage,
    RuntimeIPyWidgetMessage,
    RuntimeInputMessage,
    RuntimeOutputMessage,
    RuntimePromptMessage,
    RuntimeResultMessage,
    RuntimeStateMessage,
    RuntimeStreamMessage,
    RuntimeUpdateOutputMessage,
} from './types/supervisor-api';

const NOTEBOOK_CONTROLLER_ID = 'python-supervisor';
const NOTEBOOK_TYPE = 'jupyter-notebook';
const EXECUTION_SOURCE = 'python.supervisor.notebook';

function getCellId(cell: vscode.NotebookCell): string {
    const metadataId = (cell.metadata as { id?: unknown }).id;
    return typeof metadataId === 'string' && metadataId.length > 0 ? metadataId : cell.document.uri.toString();
}

function outputItems(data: Record<string, unknown>): vscode.NotebookCellOutputItem[] {
    return Object.entries(data).map(([mime, value]) => {
        if (value instanceof Uint8Array) {
            return new vscode.NotebookCellOutputItem(value, mime);
        }
        if (typeof value === 'string') {
            if (mime.startsWith('image/')) {
                return new vscode.NotebookCellOutputItem(Buffer.from(value, 'base64'), mime);
            }
            return vscode.NotebookCellOutputItem.text(value, mime);
        }
        return vscode.NotebookCellOutputItem.json(value, mime);
    });
}

function outputFromData(
    data: Record<string, unknown>,
    outputId?: string,
    outputMetadata?: Record<string, unknown>,
): vscode.NotebookCellOutput {
    return new vscode.NotebookCellOutput(outputItems(data), { outputId, metadata: outputMetadata });
}

export class PythonSupervisorNotebookController implements vscode.Disposable {
    private readonly _controller: vscode.NotebookController;
    private _disposed = false;

    constructor(
        private readonly _runtimeRouter: PythonConsoleRuntimeRouter,
        private readonly _services: ILanguageContributionServices,
    ) {
        this._controller = vscode.notebooks.createNotebookController(
            NOTEBOOK_CONTROLLER_ID,
            NOTEBOOK_TYPE,
            'Python (Supervisor)',
        );
        this._controller.supportedLanguages = [PYTHON_LANGUAGE_ID];
        this._controller.description = 'Execute Python notebooks with vscode-supervisor';
        this._controller.supportsExecutionOrder = true;
        this._controller.executeHandler = (cells, notebook) => this.executeCells(cells, notebook);
        this._controller.interruptHandler = (notebook) => this.interruptNotebook(notebook);
    }

    get controller(): vscode.NotebookController {
        return this._controller;
    }

    dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._controller.dispose();
    }

    private async executeCells(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument): Promise<void> {
        let session: ILanguageRuntimeSession;
        try {
            session = await this.getOrCreateSession(notebook);
        } catch (error) {
            const message = error instanceof Error ? error : new Error(String(error));
            this._services.logChannel.error(`[Python Supervisor] Cannot execute notebook cells: ${message.message}`);
            await Promise.all(cells.map((cell) => this.failCell(cell, message)));
            return;
        }

        for (const cell of cells) {
            await this.executeCell(session, cell, notebook);
        }
    }

    private async getOrCreateSession(notebook: vscode.NotebookDocument): Promise<ILanguageRuntimeSession> {
        const existing = this._services.runtimeSessionService.getNotebookSessionForNotebookUri(notebook.uri);
        if (existing && String(existing.state) !== 'exited') {
            return existing;
        }

        let metadata = await this._runtimeRouter.resolveRuntimeMetadata(EXECUTION_SOURCE, notebook.uri);
        if (!metadata) {
            const activeInstallation = await this._runtimeRouter.resolveActiveInstallation(notebook.uri);
            const installation = await this._services.runtimeSessionService.selectInstallation<
                PythonRuntimeInstallation
            >(PYTHON_LANGUAGE_ID, {
                allowBrowse: true,
                forcePick: true,
                persistSelection: true,
                preselectRuntimePath: activeInstallation?.pythonPath,
                placeHolder: 'Select a Python interpreter for this notebook',
                title: 'Python Supervisor Runtime',
            });
            if (!installation) {
                throw new Error('No Python interpreter was selected for the notebook.');
            }
            metadata = this._runtimeRouter.registerInstallation(installation);
        }

        await this._services.runtimeSessionService.selectRuntime(metadata.runtimeId, EXECUTION_SOURCE, notebook.uri);
        const session = this._services.runtimeSessionService.getNotebookSessionForNotebookUri(notebook.uri);
        if (!session) {
            throw new Error(`Supervisor did not create a notebook session for ${notebook.uri.toString()}.`);
        }
        return session;
    }

    private async executeCell(
        session: ILanguageRuntimeSession,
        cell: vscode.NotebookCell,
        notebook: vscode.NotebookDocument,
    ): Promise<void> {
        const execution = this._controller.createNotebookCellExecution(cell);
        const executionId = crypto.randomUUID();
        const outputs: vscode.NotebookCellOutput[] = [];
        const disposables: vscode.Disposable[] = [];
        let failed = false;
        let finished = false;
        let clearOnNextOutput = false;
        let outputQueue = Promise.resolve();
        let resolveCompletion: () => void;
        const completion = new Promise<void>((resolve) => {
            resolveCompletion = resolve;
        });

        const enqueueOutput = (update: () => Thenable<void>, isClear = false): void => {
            outputQueue = outputQueue
                .then(async () => {
                    if (!isClear && clearOnNextOutput) {
                        clearOnNextOutput = false;
                        outputs.length = 0;
                        await execution.clearOutput();
                    }
                    await update();
                })
                .catch((error) => {
                    failed = true;
                    this._services.logChannel.error(
                        `[Python Supervisor] Failed to update notebook output: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    );
                });
        };

        const appendOutput = async (output: vscode.NotebookCellOutput): Promise<void> => {
            await execution.appendOutput(output);
            outputs.push(output);
        };

        const finish = async (success: boolean | undefined): Promise<void> => {
            if (finished) {
                return;
            }
            finished = true;
            disposables.forEach((disposable) => disposable.dispose());
            await outputQueue;
            execution.end(failed ? false : success, Date.now());
            resolveCompletion();
        };

        const isCurrentExecution = (message: { parent_id: string }): boolean => message.parent_id === executionId;

        disposables.push(
            session.onDidReceiveRuntimeMessageStream((message: RuntimeStreamMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                enqueueOutput(() =>
                    appendOutput(
                        new vscode.NotebookCellOutput([
                            message.name === 'stderr'
                                ? vscode.NotebookCellOutputItem.stderr(message.text)
                                : vscode.NotebookCellOutputItem.stdout(message.text),
                        ]),
                    ),
                );
            }),
            session.onDidReceiveRuntimeMessageInput((message: RuntimeInputMessage) => {
                if (isCurrentExecution(message)) {
                    execution.executionOrder = message.execution_count;
                }
            }),
            session.onDidReceiveRuntimeMessageError((message: RuntimeErrorMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                failed = true;
                const error = new Error(message.message);
                error.name = message.name;
                error.stack = message.traceback.join('\n');
                enqueueOutput(() =>
                    appendOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(error)])),
                );
            }),
            session.onDidReceiveRuntimeMessageOutput((message: RuntimeOutputMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                enqueueOutput(() =>
                    appendOutput(outputFromData(message.data, message.output_id, message.outputMetadata)),
                );
            }),
            session.onDidReceiveRuntimeMessageResult((message: RuntimeResultMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                execution.executionOrder = message.execution_count;
                enqueueOutput(() =>
                    appendOutput(outputFromData(message.data, message.output_id, message.outputMetadata)),
                );
            }),
            session.onDidReceiveRuntimeMessagePrompt((message: RuntimePromptMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                void (async () => {
                    try {
                        const reply = await vscode.window.showInputBox({
                            ignoreFocusOut: true,
                            password: message.password,
                            prompt: message.prompt,
                        });
                        if (reply === undefined) {
                            failed = true;
                            await session.interrupt();
                            return;
                        }
                        await session.replyToPrompt(message.id, reply);
                    } catch (error) {
                        failed = true;
                        this._services.logChannel.error(
                            `[Python Supervisor] Failed to answer notebook prompt: ${
                                error instanceof Error ? error.message : String(error)
                            }`,
                        );
                    }
                })();
            }),
            session.onDidReceiveRuntimeMessageClearOutput((message) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                enqueueOutput(async () => {
                    clearOnNextOutput = message.wait;
                    if (!message.wait) {
                        outputs.length = 0;
                        await execution.clearOutput();
                    }
                }, true);
            }),
            session.onDidReceiveRuntimeMessageUpdateOutput((message: RuntimeUpdateOutputMessage) => {
                if (!isCurrentExecution(message)) {
                    return;
                }
                enqueueOutput(async () => {
                    const output = outputs.find(item => item.metadata?.outputId === message.output_id);
                    if (!output) {
                        await appendOutput(outputFromData(message.data, message.output_id, message.outputMetadata));
                        return;
                    }
                    output.items = outputItems(message.data);
                    if (message.outputMetadata === undefined) {
                        await execution.replaceOutputItems(output.items, output);
                    } else {
                        // VS Code can replace items alone, but metadata belongs to the whole output.
                        output.metadata = { ...output.metadata, metadata: message.outputMetadata };
                        await execution.replaceOutput(outputs);
                    }
                });
            }),
            session.onDidReceiveRuntimeMessageIPyWidget((message: RuntimeIPyWidgetMessage) => {
                const original = message.original_message;
                if (!isCurrentExecution(original) || !original.data) {
                    return;
                }
                const output = outputFromData(original.data, original.output_id);
                enqueueOutput(() => appendOutput(output));
            }),
            session.onDidReceiveRuntimeMessageState((message: RuntimeStateMessage) => {
                if (isCurrentExecution(message) && message.state === 'idle') {
                    void finish(!failed);
                }
            }),
            session.onDidEndSession(() => {
                failed = true;
                void finish(false);
            }),
            execution.token.onCancellationRequested(() => {
                failed = true;
                void (async () => {
                    try {
                        await session.interrupt();
                    } catch (error) {
                        this._services.logChannel.error(
                            `[Python Supervisor] Failed to interrupt notebook execution: ${
                                error instanceof Error ? error.message : String(error)
                            }`,
                        );
                    } finally {
                        await finish(false);
                    }
                })();
            }),
        );

        // A rejected submission can emit cancellation before throwing. Let the catch
        // handler append the error before ending the cell in that case.
        let submitted = false;
        let cancelled = false;
        if (session.onDidCancelExecution) {
            disposables.push(
                session.onDidCancelExecution((id) => {
                    if (id === executionId) {
                        cancelled = true;
                        if (submitted) {
                            void finish(false);
                        }
                    }
                }),
            );
        }

        execution.start(Date.now());
        try {
            await execution.clearOutput();
            if (finished) {
                return completion;
            }
            await session.execute(
                cell.document.getText(),
                executionId,
                'interactive' as RuntimeCodeExecutionMode,
                'stop' as RuntimeErrorBehavior,
                {
                    source: EXECUTION_SOURCE,
                    fileUri: notebook.uri,
                    metadata: { cellId: getCellId(cell) },
                },
            );
            submitted = true;
            if (cancelled) {
                await finish(false);
            }
        } catch (error) {
            if (finished) {
                return completion;
            }
            failed = true;
            enqueueOutput(() =>
                appendOutput(
                    new vscode.NotebookCellOutput([
                        vscode.NotebookCellOutputItem.error(error instanceof Error ? error : new Error(String(error))),
                    ]),
                ),
            );
            await finish(false);
            return;
        }

        await completion;
    }

    private async failCell(cell: vscode.NotebookCell, error: Error): Promise<void> {
        const execution = this._controller.createNotebookCellExecution(cell);
        execution.start(Date.now());
        await execution.replaceOutput(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(error)]));
        execution.end(false, Date.now());
    }

    private async interruptNotebook(notebook: vscode.NotebookDocument): Promise<void> {
        await this._services.runtimeSessionService.getNotebookSessionForNotebookUri(notebook.uri)?.interrupt();
    }
}
