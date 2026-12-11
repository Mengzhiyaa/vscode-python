import * as vscode from 'vscode';
import type { IDataImporter, ISupervisorFrameworkApi } from '../types/supervisor-api';
import {
    escapePythonString,
    generatePandasImportCode,
    generateSasImportCode,
    PYTHON_KEYWORDS,
} from './pandasCodeGenerator';

function formatPathLiteral(uri: vscode.Uri): string {
    const filePath = vscode.workspace.getWorkspaceFolder(uri) ? vscode.workspace.asRelativePath(uri, false) : uri.fsPath;
    return `"${escapePythonString(filePath.replace(/\\/g, '/'))}"`;
}

export function createPandasDataImporter(): IDataImporter {
    return {
        id: 'python.pandas',
        languageId: 'python',
        displayName: 'Python (pandas)',
        fileExtensions: ['csv', 'tsv', 'xlsx', 'parquet', 'parq'],
        reservedNames: [...PYTHON_KEYWORDS],
        generateCode: async (request) => {
            return generatePandasImportCode({
                pathLiteral: formatPathLiteral(request.fileUri),
                variableName: request.variableName,
                hasHeaderRow: request.options.hasHeaderRow,
                sheetName: request.options.sheetName,
                view: request.view,
            });
        },
    };
}

export function createSasDataImporter(): IDataImporter {
    return {
        id: 'python.pyreadstat',
        languageId: 'python',
        displayName: 'Python (pyreadstat)',
        fileExtensions: ['sas7bdat', 'xpt'],
        reservedNames: [...PYTHON_KEYWORDS, '_pyreadstat'],
        generateCode: async (request) =>
            generateSasImportCode(
                {
                    pathLiteral: formatPathLiteral(request.fileUri),
                    variableName: request.variableName,
                    view: request.view,
                },
                request.fileUri.path.toLowerCase().endsWith('.xpt') ? 'xpt' : 'sas7bdat',
            ),
    };
}

export function registerPythonDataImporters(
    api: Pick<ISupervisorFrameworkApi, 'registerDataImporter'>,
): vscode.Disposable {
    const pandas = api.registerDataImporter(createPandasDataImporter());
    try {
        return vscode.Disposable.from(pandas, api.registerDataImporter(createSasDataImporter()));
    } catch (error) {
        pandas.dispose();
        throw error;
    }
}
