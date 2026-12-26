import assert from 'node:assert/strict';
import { it } from 'node:test';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const api = require('../api');

it('passes the settings page requests on to the app', async () => {
    const asked: string[] = [];
    const app = {
        validateCredentials: async () => { asked.push('hub'); return { result: 'ok' }; },
        validateAccountCredentials: async () => { asked.push('account'); return { result: 'ok' }; },
        getAccountHubs: async () => { asked.push('hubs'); return { result: 'ok' }; },
        getDiagnostics: async () => { asked.push('report'); return { result: 'ok' }; },
    };
    const data = { homey: { app }, body: {} };
    const log = console.log;
    console.log = () => { };
    try {
        for (const route of ['postLogin', 'postAccountLogin', 'postAccountHubs', 'postDiagnostics'])
            assert.deepEqual(await api[route](data), { result: 'ok' });
    } finally {
        console.log = log;
    }
    assert.deepEqual(asked, ['hub', 'account', 'hubs', 'report']);
});
