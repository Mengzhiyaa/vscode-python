// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as sinon from 'sinon';
import { Uri } from 'vscode';
import { registerPythonDataImporters } from '../../../client/supervisor/dataImport/pandasImporter';
import type { IDataImporter } from '../../../client/supervisor/types/supervisor-api';

suite('Python Supervisor - SAS data import', () => {
    test('registers both importers and preserves the view in generated SAS code', async () => {
        const collected: IDataImporter[] = [];
        const dispose = sinon.spy();
        const api = {
            registerDataImporter(importer: IDataImporter) {
                collected.push(importer);
                return { dispose };
            },
        };
        const registration = registerPythonDataImporters(api);
        try {
            assert.deepStrictEqual(
                collected.map(({ id }) => id),
                ['python.pandas', 'python.pyreadstat'],
            );
            assert.deepStrictEqual(collected[1].fileExtensions, ['sas7bdat', 'xpt']);
            const importer = collected[1];
            const view = { rowFilters: [], sortKeys: [{ columnName: 'score', ascending: false }] };
            const transport = await importer.generateCode({
                fileUri: Uri.file('/tmp/data.XPT'),
                options: {},
                variableName: 'table',
                view,
            });
            assert.ok(transport);
            assert.match(transport.code, /table = _pyreadstat\.read_xport\(".+data\.XPT"\)\[0\]/);
            assert.match(transport.code, /table = table\.sort_values\("score", ascending=False\)/);
            const dataset = await importer.generateCode({
                fileUri: Uri.file('/tmp/input.sas7bdat'),
                options: {},
                variableName: 'data',
            });
            assert.ok(dataset);
            assert.match(dataset.code, /data = _pyreadstat\.read_sas7bdat\(/);
        } finally {
            registration.dispose();
        }
        sinon.assert.calledTwice(dispose);
    });
});
