/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { ZappiBoostMode } from 'myenergi-api';
import { readProjectJson } from './support/homey';
import { createDevice, createHomey, FakeHomey, flush, SERIAL, useFakeClock } from './support/harness';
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

    it('starts a manual boost above what the session has already charged', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        const state = await api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 12 } });
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode'), [[SERIAL, ZappiBoostMode.Manual, 12, '0000']]);
        assert.equal(Number(state.boost.done.toFixed(1)), 8.4);
        assert.equal(state.boost.target, 12);
        assert.equal(state.boost.until, null);
    });

    it('refuses a manual boost at or below what the session has already charged', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await assert.rejects(api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 8 } }), /already charged/);
        await fake.publish('zappi', { ...status(), che: 8 });
        await assert.rejects(api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 8 } }), /already charged/);
        assert.equal(fake.hub.callsTo('setZappiBoostMode').length, 0);
    });

    it('refuses a manual boost that is not a whole number from 1 to 100', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await fake.publish('zappi', { ...status(), che: 0 });
        for (const kwh of [0, -5, 12.5, 101, 9999, Number.NaN, '12.5' as any]) {
            await assert.rejects(
                api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh } }),
                /whole number from 1 to 100/,
            );
        }
        assert.equal(fake.hub.callsTo('setZappiBoostMode').length, 0);

        await api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 1 } });
        await api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 100 } });
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode'), [
            [SERIAL, ZappiBoostMode.Manual, 1, '0000'],
            [SERIAL, ZappiBoostMode.Manual, 100, '0000'],
        ]);
    });

    it('refuses to start a manual boost while the charge mode is Fast or Off', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await api.setMode({ homey: homeyWith(device), body: { zappiId: SERIAL, mode: 'FAST' } });
        await assert.rejects(api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 12 } }), /Fast/);
        await api.setMode({ homey: homeyWith(device), body: { zappiId: SERIAL, mode: 'OFF' } });
        await assert.rejects(api.startBoost({ homey: homeyWith(device), body: { zappiId: SERIAL, kwh: 12 } }), /Off/);
        assert.equal(fake.hub.callsTo('setZappiBoostMode').length, 0);
    });

    it('stops a boost', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        const state = await api.stopBoost({ homey: homeyWith(device), body: { zappiId: SERIAL } });
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode'), [[SERIAL, ZappiBoostMode.Stop, undefined, undefined]]);
        assert.equal(state.boost, null);
    });

    it('refuses to stop a boost while the charge mode is Off', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await api.setMode({ homey: homeyWith(device), body: { zappiId: SERIAL, mode: 'OFF' } });
        await assert.rejects(api.stopBoost({ homey: homeyWith(device), body: { zappiId: SERIAL } }), /Off/);
        assert.equal(fake.hub.callsTo('setZappiBoostMode').length, 0);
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
            __: (key: string, tokens?: Record<string, string>) => {
                let text = key.split('.').reduce((entry, part) => entry?.[part], texts) ?? key;
                if (typeof text === 'string' && tokens)
                    for (const [name, value] of Object.entries(tokens))
                        text = text.replaceAll(`__${name}__`, value);
                return text;
            },
            api: async (method: 'GET' | 'POST', path: string, body?: object) => {
                requests.push([method, path]);
                if (fail)
                    throw new Error('no');
                const homey = homeyWith(device);
                if (method === 'GET')
                    return api.getStatus({ homey, query: { zappiId: new URLSearchParams(path.slice(1)).get('zappiId') } });
                const parsed = JSON.parse(JSON.stringify(body));
                if (path === '/boost')
                    return api.startBoost({ homey, body: parsed });
                if (path === '/boost/stop')
                    return api.stopBoost({ homey, body: parsed });
                return api.setMode({ homey, body: parsed });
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

    it('starts and stops a manual boost', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await fake.publish('zappi', { ...status(), bss: 0, sbk: 0 });
        await open();
        assert.equal(get('#boost').hidden, true);
        assert.equal(get('#boostStop').hidden, true);

        const input = get('#boostKwh');
        input.value = '15';
        input.dispatchEvent(new window.Event('input'));
        get('#boostStart').click();
        await flush();
        assert.deepEqual(requests.at(-1), ['POST', '/boost']);
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode').at(-1), [SERIAL, ZappiBoostMode.Manual, 15, '0000']);
        assert.equal(get('#boost').hidden, false);
        assert.equal(get('#boostStop').hidden, false);
        assert.match(get('#boostText').textContent, /15[.,]0 kWh/);

        get('#boostStop').click();
        await flush();
        assert.deepEqual(requests.at(-1), ['POST', '/boost/stop']);
        assert.equal(get('#boost').hidden, true);
        assert.equal(get('#boostStop').hidden, true);
    });

    it('disables starting a boost smaller than what the session has charged', async () => {
        await open();
        const input = get('#boostKwh');
        input.value = '5';
        input.dispatchEvent(new window.Event('input'));
        assert.equal(get('#boostStart').disabled, true);
        assert.equal(get('#boostHint').hidden, false);
        assert.match(get('#boostHint').textContent, /8[.,]4 kWh/);

        get('#boostStart').click();
        await flush();
        assert.equal(requests.some(([, path]) => path === '/boost'), false);
    });

    it('disables stopping a boost while the mode is Off', async () => {
        await open();
        get('[data-mode="OFF"]').click();
        await flush();
        assert.equal(get('#boostStop').hidden, false);
        assert.equal(get('#boostStop').disabled, true);
        assert.equal(get('#boostHint').hidden, false);
        assert.match(get('#boostHint').textContent, /Off/);

        get('#boostStop').click();
        await flush();
        assert.equal(requests.some(([, path]) => path === '/boost/stop'), false);

        get('[data-mode="ECO"]').click();
        await flush();
        assert.equal(get('#boostStop').disabled, false);
        assert.equal(get('#boostHint').hidden, true);
    });

    it('disables starting a boost while the mode is Fast or Off', async () => {
        await fake.publish('zappi', { ...status(), bss: 0, sbk: 0 });
        await open();

        get('[data-mode="FAST"]').click();
        await flush();
        assert.equal(get('#boostStart').disabled, true);
        assert.equal(get('#boostKwh').disabled, true);
        assert.equal(get('#boostHint').hidden, false);
        assert.match(get('#boostHint').textContent, /Fast/);
        get('#boostStart').click();
        await flush();
        assert.equal(requests.some(([, path]) => path === '/boost'), false);

        get('[data-mode="OFF"]').click();
        await flush();
        assert.equal(get('#boostStart').disabled, true);
        assert.equal(get('#boostKwh').disabled, true);
        assert.equal(get('#boostHint').hidden, false);
        assert.match(get('#boostHint').textContent, /Off/);
        get('#boostStart').click();
        await flush();
        assert.equal(requests.some(([, path]) => path === '/boost'), false);

        get('[data-mode="ECO"]').click();
        await flush();
        assert.equal(get('#boostStart').disabled, false);
        assert.equal(get('#boostKwh').disabled, false);
        assert.equal(get('#boostHint').hidden, true);
    });

    it('allows only whole numbers from 1 to 100 kWh', async () => {
        fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
        await fake.publish('zappi', { ...status(), che: 0, bss: 0, sbk: 0 });
        await open();

        const input = get('#boostKwh');
        assert.equal(input.getAttribute('min'), '1');
        assert.equal(input.getAttribute('max'), '100');
        assert.equal(input.getAttribute('step'), '1');

        for (const bad of ['12.5', '9999', '101', '0', '-1']) {
            input.value = bad;
            input.dispatchEvent(new window.Event('input'));
            assert.equal(get('#boostStart').disabled, true, `expected disabled for ${bad}`);
            assert.equal(get('#boostHint').hidden, false, `expected hint for ${bad}`);
            assert.match(get('#boostHint').textContent, /1 to 100/);
            get('#boostStart').click();
            await flush();
        }
        assert.equal(requests.some(([, path]) => path === '/boost'), false);

        input.value = '100';
        input.dispatchEvent(new window.Event('input'));
        assert.equal(get('#boostStart').disabled, false);
        assert.equal(get('#boostHint').hidden, true);
        get('#boostStart').click();
        await flush();
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode').at(-1), [SERIAL, ZappiBoostMode.Manual, 100, '0000']);
    });

    it('resets the suggested kWh when a boost has started and when a new session begins', async () => {
        const clock = useFakeClock();
        try {
            fake.hub.answers.setZappiBoostMode = () => ({ status: 0 });
            await fake.publish('zappi', { ...status(), che: 16.4, bss: 0, sbk: 0 });
            await open();
            assert.equal(get('#boostKwh').value, '18');

            // A new session starts: suggested kWh drops back from 18 to 10.
            await fake.publish('zappi', { ...status(), che: 0, bss: 0, sbk: 0 });
            await refresh();
            assert.equal(get('#boostKwh').value, '10');
            assert.equal(get('#boostHint').hidden, true);

            // User types a value and starts a boost: field resets, and when the
            // boost finishes no stale "must be more than" hint remains.
            await fake.publish('zappi', { ...status(), che: 8.4, bss: 0, sbk: 0 });
            await refresh();
            const input = get('#boostKwh');
            input.value = '12';
            input.dispatchEvent(new window.Event('input'));
            get('#boostStart').click();
            await flush();
            assert.equal(input.value, '10');

            clock.advance(60);
            await fake.publish('zappi', { ...status(), che: 12, bsm: 0, tbk: 0, bss: 0, sbk: 0 });
            await refresh();
            assert.equal(input.value, '13');
            assert.equal(get('#boostStart').disabled, false);
            assert.equal(get('#boostHint').hidden, true);

            // A typed too-small value and its hint also clear when a new session begins.
            input.value = '5';
            input.dispatchEvent(new window.Event('input'));
            assert.equal(get('#boostHint').hidden, false);
            assert.equal(get('#boostStart').disabled, true);
            await fake.publish('zappi', { ...status(), che: 0, bsm: 0, tbk: 0, bss: 0, sbk: 0 });
            await refresh();
            assert.equal(input.value, '10');
            assert.equal(get('#boostHint').hidden, true);
            assert.equal(get('#boostStart').disabled, false);
        } finally {
            clock.restore();
        }
    });

    it('says when a boost change could not be saved', async () => {
        await open();
        fail = true;
        get('#boostStop').click();
        await flush();
        assert.match(get('#error').textContent, /Could not change the boost/);
        assert.equal(get('#boostStop').disabled, false);
    });
});
