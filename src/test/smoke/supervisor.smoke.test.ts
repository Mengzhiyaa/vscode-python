// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import type {
    ILanguageRuntimeSession,
    ISupervisorFrameworkApi,
    RuntimeResultMessage,
    RuntimeStreamMessage,
} from '../../client/supervisor/types/supervisor-api';
import { waitForCondition } from '../common';
import { IS_SMOKE_TEST } from '../constants';
import { closeActiveWindows, initialize } from '../initialize';

const SUPERVISOR_EXTENSION_ID = 'mengzhiya.vscode-supervisor';
const PYTHON_LANGUAGE_ID = 'python';
const START_CONSOLE_COMMAND = 'python.startSupervisorConsole';
const STAGE_TIMEOUT = 30_000;
const CONDITION_TIMEOUT = 25_000;
// Keep Mocha's watchdog above the combined stage budgets so the stage that
// stalls can report its own failure and finish cleanup first.
const TEST_TIMEOUT = 12 * STAGE_TIMEOUT;
type SmokeStage<T> = (token: vscode.CancellationToken) => PromiseLike<T>;

function isIdle(session: ILanguageRuntimeSession): boolean {
    return session.state === 'idle' || session.state === 'ready';
}

async function executeAndCollectOutput(
    session: ILanguageRuntimeSession,
    code: string,
    token: vscode.CancellationToken,
): Promise<string> {
    const output: string[] = [];
    const disposables = [
        session.onDidReceiveRuntimeMessageStream((message: RuntimeStreamMessage) => output.push(message.text)),
        session.onDidReceiveRuntimeMessageResult((message: RuntimeResultMessage) => {
            const text = message.data['text/plain'];
            if (typeof text === 'string') {
                output.push(text);
            }
        }),
    ];

    try {
        await session.executeAndWait(code, { attribution: { source: 'python.supervisor.smokeTest' } }, token);
    } finally {
        disposables.forEach((disposable) => disposable.dispose());
    }

    return output.join('');
}

suite('Smoke Test: Python Supervisor integration', function () {
    // A Mocha timeout does not cancel the pending runtime operation. Retrying
    // would overlap startup or execution with the next attempt.
    this.retries(0);
    let supervisorApi: ISupervisorFrameworkApi;

    async function runStage<T>(name: string, action: SmokeStage<T>, timeoutMs = STAGE_TIMEOUT): Promise<T> {
        console.log(`[Python Supervisor smoke] Starting: ${name}`);
        let timer: NodeJS.Timeout | undefined;
        const cancellation = new vscode.CancellationTokenSource();
        try {
            const result = await Promise.race([
                Promise.resolve().then(() => action(cancellation.token)),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`${name} timed out after ${timeoutMs}ms`));
                        cancellation.cancel();
                    }, timeoutMs);
                }),
            ]);
            console.log(`[Python Supervisor smoke] Completed: ${name}`);
            return result;
        } catch (error) {
            console.error(
                `[Python Supervisor smoke] Failed: ${name}`,
                JSON.stringify({
                    workspaceTrusted: vscode.workspace.isTrusted,
                    discoveredRuntimeCount: supervisorApi?.services.runtimeStartupService.discoveredRuntimeCount,
                    sessions: supervisorApi?.services.runtimeSessionService.sessions.map((session) => ({
                        sessionId: session.sessionId,
                        state: session.state,
                        runtimePath: session.runtimeMetadata.runtimePath,
                        languageId: session.runtimeMetadata.languageId,
                    })),
                }),
                error,
            );
            throw error;
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            cancellation.dispose();
        }
    }

    async function startPythonConsole(): Promise<ILanguageRuntimeSession> {
        await runStage(
            'start Python console command',
            () => vscode.commands.executeCommand(START_CONSOLE_COMMAND),
            60_000,
        );
        await runStage('wait for Python console session creation', () =>
            waitForCondition(
                async () =>
                    !!supervisorApi.services.runtimeSessionService.getConsoleSessionForLanguage(PYTHON_LANGUAGE_ID),
                CONDITION_TIMEOUT,
                'Python Supervisor console session was not created',
            ),
        );
        const session = supervisorApi.services.runtimeSessionService.getConsoleSessionForLanguage(PYTHON_LANGUAGE_ID);
        assert.ok(session, 'Expected a Python Supervisor console session');
        await runStage('wait for Python console to become idle', () =>
            waitForCondition(
                async () => isIdle(session),
                CONDITION_TIMEOUT,
                'Python Supervisor console did not become idle',
            ),
        );
        return session;
    }

    suiteSetup(async function () {
        if (!IS_SMOKE_TEST) {
            return this.skip();
        }

        await initialize();
        const extension = vscode.extensions.getExtension<ISupervisorFrameworkApi>(SUPERVISOR_EXTENSION_ID);
        assert.ok(extension, `Expected ${SUPERVISOR_EXTENSION_ID} to be installed`);
        supervisorApi = await extension.activate();
        return undefined;
    });

    suiteTeardown(async function () {
        this.timeout(2 * STAGE_TIMEOUT + 10_000);
        const session = supervisorApi?.services.runtimeSessionService.getConsoleSessionForLanguage(PYTHON_LANGUAGE_ID);
        if (session) {
            try {
                if (session.state === 'busy' || session.state === 'interrupting') {
                    await runStage('force quit Python console during cleanup', () =>
                        supervisorApi.services.runtimeSessionService.forceQuitSession(session.sessionId),
                    );
                }
                await runStage('delete Python console during cleanup', () =>
                    supervisorApi.services.runtimeSessionService.deleteSession(session.sessionId),
                );
            } catch (error) {
                console.warn(`Failed to clean up Python Supervisor smoke session: ${error}`);
            }
        }
        await closeActiveWindows();
    });

    test('registers Python support and discovers an interpreter runtime', async () => {
        assert.strictEqual(typeof supervisorApi.version, 'string');
        assert.strictEqual(supervisorApi.apiVersion, 2);
        assert.strictEqual(supervisorApi.protocolVersion.major, 2);
        assert.strictEqual(typeof supervisorApi.languages.forExtension, 'function');

        await runStage('discover Python runtime', () =>
            waitForCondition(
                async () => supervisorApi.services.runtimeStartupService.discoveredRuntimeCount > 0,
                CONDITION_TIMEOUT,
                'Supervisor did not discover the Python runtime contributed by vscode-python',
            ),
        );
    }).timeout(TEST_TIMEOUT);

    test('starts a real Python console and receives runtime output', async () => {
        const session = await startPythonConsole();

        assert.strictEqual(session.runtimeMetadata.languageId, PYTHON_LANGUAGE_ID);
        const marker = `SUPERVISOR_SMOKE_${crypto.randomUUID().replace(/-/g, '')}`;
        const output = await runStage('execute Python code and receive output', (token) =>
            executeAndCollectOutput(session, `print(${JSON.stringify(marker)})`, token),
        );

        assert.ok(output.includes(marker), `Expected Python runtime output to include ${marker}; received: ${output}`);
    }).timeout(TEST_TIMEOUT);

    test('interrupts, restarts, and deletes the Python console session', async () => {
        const session = await startPythonConsole();
        const executionId = crypto.randomUUID();
        const sentinel = `smoke_${executionId.replace(/-/g, '')}`;
        let started = false;
        let errorName: string | undefined;
        const disposables = [
            session.onDidChangeRuntimeState((state) => {
                console.log(`[Python Supervisor smoke] Session ${session.sessionId}: ${state}`);
            }),
            session.onDidReceiveRuntimeMessageStream((message) => {
                if (message.parent_id === executionId && message.text.includes(sentinel)) {
                    started = true;
                }
            }),
            // Jupyter reports the exception type in ename. KeyboardInterrupt can have an empty evalue.
            session.onDidReceiveRuntimeMessageError((message) => {
                if (message.parent_id === executionId) {
                    errorName = message.name;
                }
            }),
        ];

        try {
            session.execute(
                `import time\n${sentinel} = True\nprint("${sentinel}", flush=True)\nwhile True:\n    time.sleep(0.1)`,
                executionId,
                undefined,
                undefined,
                { source: 'python.supervisor.smokeTest.interrupt' },
            );
            await runStage('wait for Python loop to start', () =>
                waitForCondition(
                    async () => started && session.state === 'busy',
                    CONDITION_TIMEOUT,
                    'Python Supervisor console did not start the interruptible code',
                ),
            );

            await runStage('interrupt Python console', () =>
                supervisorApi.services.runtimeSessionService.interruptSession(session.sessionId),
            );
            // The interrupt request can report idle before the execution emits its error.
            await runStage('wait for the interrupted execution to finish', () =>
                waitForCondition(
                    async () => errorName !== undefined && isIdle(session),
                    CONDITION_TIMEOUT,
                    'Expected an execution error and an idle console after interrupt',
                ),
            );
            assert.strictEqual(errorName, 'KeyboardInterrupt');

            await runStage('restart Python console', () =>
                supervisorApi.services.runtimeSessionService.restartSession(
                    session.sessionId,
                    'python.supervisor.smokeTest.restart',
                ),
            );
            await runStage('wait for Python console to become idle after restart', () =>
                waitForCondition(
                    async () => isIdle(session),
                    CONDITION_TIMEOUT,
                    'Python Supervisor console did not become idle after restart',
                ),
            );

            // A restarted kernel loses the old globals even if it goes through exited -> starting -> ready.
            const marker = `SUPERVISOR_RESTART_${crypto.randomUUID().replace(/-/g, '')}`;
            const output = await runStage('execute Python code after restart', (token) =>
                executeAndCollectOutput(session, `assert "${sentinel}" not in globals()\nprint("${marker}")`, token),
            );
            assert.ok(
                output.includes(marker),
                `Expected output after restart to include ${marker}; received: ${output}`,
            );

            await runStage('wait for Python console before deletion', () =>
                waitForCondition(async () => isIdle(session), CONDITION_TIMEOUT, 'Python console still busy'),
            );
            const deleted = await runStage('delete Python console', () =>
                supervisorApi.services.runtimeSessionService.deleteSession(session.sessionId),
            );
            assert.strictEqual(deleted, true);
            assert.strictEqual(supervisorApi.services.runtimeSessionService.getSession(session.sessionId), undefined);
        } finally {
            disposables.forEach((disposable) => disposable.dispose());
            if (session.state === 'busy' || session.state === 'interrupting') {
                try {
                    await runStage('interrupt Python console during cleanup', () =>
                        supervisorApi.services.runtimeSessionService.interruptSession(session.sessionId),
                    );
                } catch (error) {
                    console.warn(`Failed to interrupt Python Supervisor smoke session during cleanup: ${error}`);
                }
            }
        }
    }).timeout(TEST_TIMEOUT);
});
