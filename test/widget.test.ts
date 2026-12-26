/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { ZappiBoostMode } from 'myenergi-api';
import { readProjectJson } from './support/homey';
import { createDevice, createHomey, FakeHomey, flush, SERIAL } from './support/harness';
import { getFakeZappiData } from '../tools';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const api = require('../widgets/zappi-charging/api');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom');

const status = () => ({
    ...getFakeZappiData(), sno: SERIAL, ectt1: 'Internal Load', ectp1: 2600, pst: 'C2', sta: 3, zmo: 3,
    che: 8.4, bsm: 0, bss: 1, sbk: 14, sbh: 6, sbm: 15,
});

/** A Homey with the given Zappi devices, as the widget API sees it. */
const homeyWith = (...devices: any[]) => ({ drivers: { getDriver: () => ({ getDevices: () => devices }) } });

let fake: FakeHomey;
let device: any;
beforeEach(async () => {
    fake = createHomey();
    ({ device } = await createDevice(fake, 'zappi', { status: status() }));
    device.getName = () => 'Garage';
});

describe('widget API', () => {
    it('gives the state of the chosen Zappi', async () => {
        const state = await api.getStatus({ homey: homeyWith(device), query: { zappiId: SERIAL } });
        assert.equal(state.name, 'Garage');
        assert.equal(state.status, 'CHARGING');
        assert.equal(state.mode, '3');
        assert.equal(state.power, 2600);
        assert.equal(state.boost.target, 14);
        assert.equal(state.boost.until, '06:15');
        assert.equal(Number(state.boost.done.toFixed(1)), 8.4);
    });

    it('changes the charge mode', async () => {
        const state = await api.setMode({ homey: homeyWith(device), body: { zappiId: SERIAL, mode: 'ECO' } });
        assert.deepEqual(fake.hub.callsTo('setZappiChargeMode'), [[SERIAL, 2]]);
        assert.equal(state.mode, '2');
    });

    it('refuses an unknown mode', async () => {
        await assert.rejects(api.setMode({ homey: homeyWith(device), body: { zappiId: SERIAL, mode: 'TURBO' } }));
        assert.equal(fake.hub.callsTo('setZappiChargeMode').length, 0);
    });

    it('shows the chosen one of two Zappis, and never another', async () => {
        const other = { getData: () => ({ id: '20000002' }) };
        assert.equal((await api.getStatus({ homey: homeyWith(other, device), query: { zappiId: SERIAL } })).name, 'Garage');
        // The chosen Zappi is deleted and one other is left.
        await assert.rejects(api.getStatus({ homey: homeyWith(other), query: { zappiId: SERIAL } }), /not found/);
    });

    it('counts what the session has charged in a new manual boost', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await device.setBoostMode(ZappiBoostMode.Manual, 10, '0000');
        const state = await api.getStatus({ homey: homeyWith(device), query: { zappiId: SERIAL } });
        assert.equal(Number(state.boost.done.toFixed(1)), 8.4);
        assert.equal(state.boost.target, 10);
    });

    it('offers the Zappis in the widget settings', async () => {
        const { driver } = await createDevice(fake, 'zappi', { status: status() });
        driver.getDevices = () => [device];
        assert.deepEqual(await fake.widgetListeners.zappi('gar'), [{ id: SERIAL, name: 'Garage' }]);
        assert.deepEqual(await fake.widgetListeners.zappi('xyz'), []);
    });
});

describe('widget page', () => {
    let window: any;
    const requests: unknown[][] = [];
    let fail = false;
    // The page's refresh, run by hand instead of by its timer.
    let refresh: () => Promise<void>;
    const get = (selector: string) => window.document.querySelector(selector);

    async function open(settings: object = { zappi: { id: SERIAL, name: 'Garage' } }) {
        requests.length = 0;
        fail = false;
        ({ window } = new JSDOM(readFileSync('widgets/zappi-charging/public/index.html', 'utf8'), { runScripts: 'dangerously' }));
        window.setInterval = (callback: () => Promise<void>) => { refresh = callback; };
        const texts = readProjectJson('locales', 'en.json');
        window.onHomeyReady({
            ready: () => { },
            setHeight: async () => { },
            hapticFeedback: () => { },
            getSettings: () => settings,
            __: (key: string) => key.split('.').reduce((entry, part) => entry?.[part], texts) ?? key,
            api: async (method: 'GET' | 'POST', path: string, body?: object) => {
                requests.push([method, path]);
                if (fail)
                    throw new Error('no');
                const homey = homeyWith(device);
                return method === 'GET'
                    ? api.getStatus({ homey, query: { zappiId: new URLSearchParams(path.slice(1)).get('zappiId') } })
                    : api.setMode({ homey, body: JSON.parse(JSON.stringify(body)) });
            },
        });
        await flush();
    }

    afterEach(() => window.close());

    it('shows the state and marks the current mode', async () => {
        await open();
        assert.equal(get('#status').textContent, 'Charging');
        assert.equal(get('#boost').hidden, false);
        assert.equal(get('[data-mode="ECO_PLUS"]').getAttribute('aria-pressed'), 'true');
    });

    it('changes the mode from a button', async () => {
        await open();
        get('[data-mode="OFF"]').click();
        await flush();
        assert.deepEqual(requests.at(-1), ['POST', '/mode']);
        assert.equal(get('[data-mode="OFF"]').getAttribute('aria-pressed'), 'true');
    });

    it('says when the mode could not be changed', async () => {
        await open();
        fail = true;
        get('[data-mode="FAST"]').click();
        await flush();
        assert.match(get('#error').textContent, /Could not change/);
        assert.equal(get('[data-mode="ECO_PLUS"]').getAttribute('aria-pressed'), 'true');
        assert.equal(get('[data-mode="FAST"]').disabled, false);
    });

    it('keeps the failed mode change on screen for a while', async () => {
        await open();
        let now = 1000;
        window.Date.now = () => now;
        fail = true;
        get('[data-mode="FAST"]').click();
        await flush();
        fail = false;
        now += 5000;
        await refresh();
        assert.equal(get('#error').hidden, false);
        now += 10000;
        await refresh();
        assert.equal(get('#error').hidden, true);
    });

    it('hides the power and mutes the status of an unavailable Zappi', async () => {
        device.getAvailable = () => false;
        await open();
        assert.equal(get('#status').textContent, 'Unavailable');
        assert.equal(get('#status').className, 'muted');
        assert.equal(get('#powerBox').hidden, true);
    });

    it('shows an error instead of the values when the Zappi is gone', async () => {
        await open({ zappi: { id: 'deleted', name: 'Old' } });
        assert.equal(get('#content').hidden, true);
        assert.match(get('#error').textContent, /Could not read/);
    });

    it('asks for a device when none is chosen', async () => {
        await open({});
        assert.match(get('#error').textContent, /Choose a Zappi/);
        assert.equal(requests.length, 0);
    });
});
