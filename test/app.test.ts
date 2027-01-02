/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MyEnergi, MyEnergiAccount, MyEnergiAccountError } from 'myenergi-api';
import { Digest } from 'myenergi-api/dist/src/Digest';
import { readProjectJson, translate } from './support/homey';
import { ErrorLog } from '../services/errorLog';
import { anonymizeStatus } from '../services/diagnostics';
import { flush, useFakeClock } from './support/harness';
import type { MyEnergiApp } from '../app';

const HUB = { hubname: 'Home', username: '12345678', password: 'key' };
const CLIENT = 'Home_12345678';
const DATA = [{ zappi: [] }];

// The requests that would reach myenergi are replaced for each test.
const real = {
    status: MyEnergi.prototype.getStatusAll,
    login: MyEnergiAccount.prototype.login,
    hubs: MyEnergiAccount.prototype.getHubs,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
    setTimeout: global.setTimeout,
};

let clock: ReturnType<typeof useFakeClock>;
let answer: () => Promise<any>;
let requests: number;
let intervals: Map<number, { poll: () => void; ms: number }>;
let restarts: (() => void)[];
let settings: { [key: string]: any };
let listeners: { [event: string]: (key: string) => void };
let devices: { store: string; available: boolean }[];
let triggered: { id: string; tokens: object }[];

beforeEach(() => {
    clock = useFakeClock();
    requests = 0;
    answer = async () => DATA;
    MyEnergi.prototype.getStatusAll = () => {
        requests++;
        return answer();
    };
    intervals = new Map();
    let nextId = 0;
    global.setInterval = ((poll: () => void, ms: number) => {
        intervals.set(++nextId, { poll, ms });
        return nextId;
    }) as any;
    global.clearInterval = ((id: number) => intervals.delete(id)) as any;
    restarts = [];
    settings = { myenergiHubs: [HUB] };
    listeners = {};
    devices = [];
    triggered = [];
});

afterEach(() => {
    clock.restore();
    MyEnergi.prototype.getStatusAll = real.status;
    MyEnergiAccount.prototype.login = real.login;
    MyEnergiAccount.prototype.getHubs = real.hubs;
    global.setInterval = real.setInterval;
    global.clearInterval = real.clearInterval;
    global.setTimeout = real.setTimeout;
});

async function startApp() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const App = require('../app') as new () => MyEnergiApp;
    const app = new App() as any;
    app.homey = {
        __: translate,
        flow: {
            getTriggerCard: (id: string) => {
                // Like Homey, refuse a card that the app does not declare.
                if (!readProjectJson('.homeycompose', 'flow', 'triggers', `${id}.json`))
                    throw new Error(`Invalid flow card id: ${id}`);
                return { trigger: async (tokens: object) => { triggered.push({ id, tokens }); } };
            },
        },
        settings: {
            get: (key: string) => settings[key] ?? null,
            set: (key: string, value: unknown) => { settings[key] = value; },
            on: (event: string, listener: (key: string) => void) => { listeners[event] = listener; },
        },
        // Timer ids start at 1, like real ones.
        setTimeout: (callback: () => void) => restarts.push(callback),
        clearTimeout: (id: number) => { restarts[id - 1] = () => { }; },
        drivers: {
            getDrivers: () => ({
                zappi: {
                    getDevices: () => devices.map(device => ({
                        getStoreValue: () => device.store,
                        setStoreValue: async (_key: string, value: string) => { device.store = value; },
                        setAvailable: async () => { device.available = true; },
                        setUnavailable: async () => { device.available = false; },
                    })),
                },
            }),
        },
    };
    await app.onInit();
    await flush();
    return app;
}

/** Let every hub's update interval pass once. */
async function poll() {
    intervals.forEach(interval => interval.poll());
    await flush();
}

describe('polling', () => {
    it('asks each hub at its own interval, and relays the data', async () => {
        settings.myenergiHubs = [HUB, { hubname: 'Cabin', username: '2', password: 'x', pollInterval: 120 }];
        const app = await startApp();
        assert.deepEqual([...intervals.values()].map(i => i.ms), [60000, 120000]);
        const received: unknown[] = [];
        app.registerDataUpdateCallback((data: unknown) => received.push(data));
        await poll();
        assert.deepEqual(received, [DATA, DATA]);
    });

    it('asks more often while a car charges or an Eddi heats, when the hub is set to', async () => {
        settings.myenergiHubs = [{ ...HUB, pollInterval: 60, fastPollInterval: 20 }];
        const app = await startApp();
        const current = () => [...intervals.values()].map(i => i.ms);
        const next = async (data: unknown[]) => {
            answer = async () => data;
            await poll();
            return current();
        };
        assert.deepEqual(await next([{ zappi: [{ pst: 'C2', sta: 3 }] }]), [20000]);
        assert.deepEqual(await next([{ zappi: [{ pst: 'C2', sta: 5 }] }]), [60000]);
        assert.deepEqual(await next([{ eddi: [{ sta: 4 }] }]), [20000]);
        // No answer: back to the normal interval.
        assert.deepEqual(await next([]), [60000]);
        // No car.
        assert.deepEqual(await next([{ zappi: [{ pst: 'A', sta: 3 }] }]), [60000]);
        // The energy gap follows the normal interval.
        assert.equal(app.getMaxEnergyGapSeconds(CLIENT), 210);
    });

    it('keeps one interval for a hub without a shorter one', async () => {
        await startApp();
        answer = async () => [{ zappi: [{ pst: 'C2', sta: 3 }] }];
        await poll();
        assert.deepEqual([...intervals.values()].map(i => i.ms), [60000]);
    });

    it('allows a longer energy gap only for the hub that polls slowly', async () => {
        settings.myenergiHubs = [HUB, { hubname: 'Cabin', username: '2', password: 'x', pollInterval: 120 }];
        const app = await startApp();
        assert.equal(app.getMaxEnergyGapSeconds(CLIENT), 210);
        assert.equal(app.getMaxEnergyGapSeconds('Cabin_2'), 420);
    });

    it('goes on when one receiver fails', async () => {
        const app = await startApp();
        let received = 0;
        app.registerDataUpdateCallback(() => { throw new Error('broken'); });
        app.registerDataUpdateCallback(() => received++);
        await poll();
        assert.equal(received, 1);
        assert.equal(app.errors.length, 1);
    });

    it('does not ask again while a request is waiting', async () => {
        let finish!: (data: unknown) => void;
        answer = () => new Promise(resolve => { finish = resolve; });
        await startApp();
        await poll();
        await poll();
        assert.equal(requests, 1);
        answer = async () => DATA;
        finish(DATA);
        await flush();
        await poll();
        assert.equal(requests, 2);
    });

    it('marks the devices of the hub unavailable after three failures, and back again', async () => {
        // The second device is on a hub that keeps answering.
        devices = [{ store: CLIENT, available: true }, { store: 'Cabin_2', available: true }];
        settings.myenergiHubs = [HUB, { hubname: 'Cabin', username: '2', password: 'x' }];
        MyEnergi.prototype.getStatusAll = async function (this: any) {
            return this._config.username === '2' ? DATA : answer();
        };
        answer = async () => [];
        await startApp();
        await poll();
        assert.equal(devices[0].available, true);
        await poll();
        assert.deepEqual(devices.map(d => d.available), [false, true]);
        answer = async () => DATA;
        await poll();
        assert.equal(devices[0].available, true);
    });

    it('triggers once when the contact is lost, and once when it is back', async () => {
        devices = [{ store: CLIENT, available: true }];
        await startApp();
        answer = async () => [];
        for (let i = 0; i < 5; i++) {
            clock.advance(60);
            await poll();
        }
        assert.deepEqual(triggered, [{ id: 'myenergi_connection_lost', tokens: { hub: 'Home' } }]);
        answer = async () => DATA;
        clock.advance(60);
        await poll();
        await poll();
        assert.deepEqual(triggered.slice(1), [{ id: 'myenergi_connection_restored', tokens: { hub: 'Home', minutes: 6 } }]);
    });

    it('does not trigger for a short loss of contact', async () => {
        await startApp();
        answer = async () => [];
        await poll();
        await poll();
        answer = async () => DATA;
        await poll();
        assert.deepEqual(triggered, []);
    });

    it('counts a request without an answer as failed', async () => {
        global.setTimeout = ((callback: () => void) => real.setTimeout(callback, 0)) as any;
        answer = () => new Promise(() => { });
        const app = await startApp();
        await new Promise(resolve => real.setTimeout(resolve, 20));
        assert.match(String(app.errors[0]), /No answer within 30 seconds/);
    });

    it('shares a fresh answer with devices that start', async () => {
        const app = await startApp();
        const client = app.clients[CLIENT];
        assert.equal(await app.getRecentStatus(client), DATA);
        assert.equal(requests, 1);
        clock.advance(31);
        await app.getRecentStatus(client);
        assert.equal(requests, 2);
    });
});

describe('settings changes', () => {
    it('restarts once for several saved keys', async () => {
        await startApp();
        settings.apiBaseUrl = 'https://s9.myenergi.net';
        listeners.set('apiBaseUrl');
        settings.myenergiHubs = [{ ...HUB, pollInterval: 10 }];
        listeners.set('myenergiHubs');
        restarts.forEach(restart => restart());
        await flush();
        // The old schedule is stopped and one new one runs.
        assert.deepEqual([...intervals.values()].map(i => i.ms), [10000]);
        assert.equal(requests, 2);
    });

    it('ignores settings that do not affect the hubs', async () => {
        await startApp();
        listeners.set('fakeClientId');
        assert.equal(restarts.length, 0);
    });

    it('gives hubs on the same account one account client', async () => {
        settings.myenergiAccount = { email: 'a@example.com', password: 'p' };
        settings.myenergiHubs = [HUB, { hubname: 'Cabin', username: '2', password: 'x' }];
        const app = await startApp();
        const [first, second] = Object.values(app.accountClients);
        assert.ok(first);
        assert.equal(first, second);
    });
});

describe('removed hubs', () => {
    it('marks the devices of a removed hub unavailable, and back when it returns', async () => {
        devices = [{ store: CLIENT, available: true }, { store: 'Cabin_2', available: true }];
        const cabin = { hubname: 'Cabin', username: '2', password: 'x' };
        settings.myenergiHubs = [HUB, cabin];
        await startApp();
        const save = async (hubs: object[]) => {
            settings.myenergiHubs = hubs;
            listeners.set('myenergiHubs');
            restarts.forEach(restart => restart());
            await flush();
        };
        await save([HUB]);
        assert.deepEqual(devices.map(d => d.available), [true, false]);
        await save([HUB, cabin]);
        assert.deepEqual(devices.map(d => d.available), [true, true]);
    });
});

describe('renamed hubs', () => {
    it('moves the devices to the new name of the hub', async () => {
        devices = [{ store: 'Old_name_12345678', available: false }, { store: 'Cabin_2', available: true }];
        await startApp();
        assert.deepEqual(devices.map(d => d.store), [CLIENT, 'Cabin_2']);
        // The first serial number is in the settings, the second is not.
        assert.deepEqual(devices.map(d => d.available), [true, false]);
    });

    it('tells that the contact is back for a hub renamed during an outage', async () => {
        devices = [{ store: CLIENT, available: true }];
        await startApp();
        answer = async () => [];
        for (let i = 0; i < 3; i++) {
            clock.advance(60);
            await poll();
        }
        settings.myenergiHubs = [{ ...HUB, hubname: 'House' }];
        listeners.set('myenergiHubs');
        restarts.forEach(restart => restart());
        await flush();
        assert.deepEqual(devices, [{ store: 'House_12345678', available: false }]);
        answer = async () => DATA;
        clock.advance(60);
        await poll();
        assert.equal(devices[0].available, true);
        assert.deepEqual(triggered.map(t => t.id), ['myenergi_connection_lost', 'myenergi_connection_restored']);
        assert.deepEqual(triggered[1].tokens, { hub: 'House', minutes: 4 });
    });
});

describe('diagnostics report', () => {
    const STATUS = [
        { zappi: [{ sno: 10000001, ectt1: 'Grid', ectt2: 'Anna\'s shed', ht1: 'Tank 1', grd: 500, pst: 'C2', note: 'secret', linked: 12345678 }] },
        { asn: 's18.myenergi.net' },
    ];

    const VALUES = { charge_mode_txt: 'ECO+', ct1_type: 'Internal Load', meter_power: 12.5, ev_connected: true, heater_1_name: 'Anna', charger_status_txt: null };

    it('holds the values but nothing that identifies the user', async () => {
        settings.myenergiAccount = { email: 'a@example.com', password: 'pass-word' };
        answer = async () => STATUS;
        const app = await startApp();
        app.manifest = { version: '1.2.3' };
        app.homey.version = '13.0.0';
        app.homey.platformVersion = 2;
        app.homey.drivers.getDrivers = () => ({
            zappi: {
                getDevices: () => [{
                    getStoreValue: () => CLIENT,
                    getAvailable: () => true,
                    getName: () => 'Garage charger',
                    getData: () => ({ id: '10000001' }),
                    getSettings: () => ({ siteName: 'Home', zappiSerial: '10000001', includeCT1: true, totalEnergyOffset: 5, powerCalculationMode: 'automatic' }),
                    getCapabilities: () => Object.keys(VALUES),
                    getCapabilityValue: (name: keyof typeof VALUES) => VALUES[name],
                }],
            },
        });

        app.logError(new Error('Home_12345678 failed: Garage charger, key, a@example.com pass-word'));

        const report = await app.getDiagnostics();
        assert.equal(report.errors[0].message, 'Error: (hidden) failed: (hidden), (hidden), (hidden) (hidden)');
        assert.equal(report.appVersion, '1.2.3');
        assert.deepEqual(report.hubs[0].status, [
            { zappi: [{ sno: '(hidden)', ectt1: 'Grid', ectt2: '(hidden)', ht1: 'Tank 1', grd: 500, pst: 'C2', note: '(hidden)', linked: '(hidden)' }] },
            { asn: 's18.myenergi.net' },
        ]);
        assert.equal(report.homeyPlatformVersion, 2);
        assert.equal(report.hubs[0].lastAnswer, '2026-06-15T12:00:00.000Z');
        assert.deepEqual(report.devices, [{
            type: 'zappi',
            hub: 1,
            available: true,
            settings: { includeCT1: true, totalEnergyOffset: 5, powerCalculationMode: 'automatic' },
            values: { ...VALUES, heater_1_name: '(hidden)' },
        }]);
        assert.doesNotMatch(JSON.stringify(report), /12345678|10000001|\bkey\b|example|pass-word|Anna|secret|Garage/);
    });

    it('is made also when a hub gives no data', async () => {
        answer = async () => { throw new Error('offline'); };
        const app = await startApp();
        app.manifest = { version: '1.2.3' };
        const report = await app.getDiagnostics();
        assert.deepEqual(report.hubs[0].status, []);
        assert.equal(report.hubs[0].lastAnswer, null);
    });
});

describe('diagnostics text fields', () => {
    it('keeps the codes myenergi uses, but not free text in the same fields', () => {
        const codes = { deviceClass: 'ZAPPI', productCode: '3560', phaseSetting: 'AUTO', g100LockoutState: 'NONE' };
        assert.deepEqual(anonymizeStatus(codes, new Set()), codes);
        const other = { deviceClass: 'Anna Smith', productCode: '10000001', phaseSetting: 'a@example.com', g100LockoutState: 'x'.repeat(30) };
        assert.deepEqual(anonymizeStatus(other, new Set()),
            { deviceClass: '(hidden)', productCode: '(hidden)', phaseSetting: '(hidden)', g100LockoutState: '(hidden)' });
    });
});

describe('error log', () => {
    it('names a hub without data by number, so that no name is left behind', async () => {
        settings.myenergiHubs = [{ ...HUB, hubname: 'Anna Smith' }];
        answer = async () => [];
        const app = await startApp();
        await poll();
        await poll();
        const [logged] = app.errorLog.anonymized([]);
        assert.match(logged.message, /^No data from myenergi for hub 1 in 3 tries/);
    });

    it('keeps the latest 20, and counts a repeated error once', () => {
        const log = new ErrorLog();
        for (let i = 0; i < 25; i++)
            log.add('app', [`error ${i}`]);
        log.add('app', ['error 24']);
        const errors = log.anonymized([]);
        assert.equal(errors.length, 20);
        assert.equal(errors[0].message, 'error 5');
        assert.equal(errors[19].count, 2);
    });

    it('removes addresses, long numbers and keys that it was not told about', () => {
        const log = new ErrorLog();
        log.add('app', ['x@y.se https://s18.myenergi.net/cgi?a=1 10.0.0.12 87654321 AbCd1234EfGh5678IjKl', { status: -14 }]);
        log.add('app', ['y'.repeat(500)]);
        const [first, long] = log.anonymized([]);
        assert.equal(first.message, '(email) (url) (address) (number) (hidden) {"status":-14}');
        assert.equal(long.message.length, 200);
    });
});

describe('sign-in checks', () => {
    it('accepts hub credentials only when data comes back', async () => {
        const app = await startApp();
        assert.deepEqual(await app.validateCredentials(HUB), { result: 'ok' });
        answer = async () => [];
        assert.deepEqual(await app.validateCredentials(HUB), { result: 'error' });
    });

    it('checks a hub against the address it is given', async () => {
        const app = await startApp();
        let used = '';
        MyEnergi.prototype.getStatusAll = async function (this: any) {
            used = this._config.base_url;
            return DATA;
        };
        await app.validateCredentials({ ...HUB, apiBaseUrl: 'https://s9.myenergi.net' });
        assert.equal(used, 'https://s9.myenergi.net');
        await app.validateCredentials(HUB);
        assert.equal(used, 'https://s18.myenergi.net');
    });

    it('gives up on a hub check without an answer', async () => {
        const app = await startApp();
        global.setTimeout = ((callback: () => void) => real.setTimeout(callback, 0)) as any;
        answer = () => new Promise(() => { });
        assert.deepEqual(await app.validateCredentials(HUB), { result: 'error' });
    });

    it('tells a wrong password apart from a service that is down', async () => {
        const app = await startApp();
        const body = { username: 'a@example.com', password: 'p' };
        const failWith = (authFailed: boolean) => {
            MyEnergiAccount.prototype.login = async () => {
                throw Object.assign(Object.create(MyEnergiAccountError.prototype), { authFailed, message: 'no' });
            };
        };
        failWith(true);
        assert.equal((await app.validateAccountCredentials(body)).result, 'error');
        failWith(false);
        assert.equal((await app.validateAccountCredentials(body)).result, 'unavailable');
    });

    it('lists the hubs of an account', async () => {
        const app = await startApp();
        MyEnergiAccount.prototype.getHubs = async () => [{ hubName: 'Home', serialNo: 12345678, hubPassword: 'key' }] as any;
        assert.deepEqual(await app.getAccountHubs({ username: 'a@example.com', password: 'p' }),
            { result: 'ok', hubs: [{ hubName: 'Home', serialNo: '12345678', apiKey: 'key' }] });
    });
});

describe('hub status for the settings page', () => {
    const realGet = Digest.prototype.get;
    afterEach(() => { Digest.prototype.get = realGet; });

    it('tells when a hub last answered, without asking for a reason', async () => {
        Digest.prototype.get = async () => { throw new Error('not expected'); };
        const app = await startApp();
        assert.deepEqual(await app.getHubStatus(), [
            { hubname: HUB.hubname, username: HUB.username, lastAnswer: '2026-06-15T12:00:00.000Z', failedPolls: 0, problem: null },
        ]);
    });

    it('tells why a hub does not answer, without its API key', async () => {
        answer = async () => [];
        const app = await startApp();
        const problem = async (error: unknown, text = '[{"zappi":[]}]') => {
            Digest.prototype.get = async () => { if (error) throw error; return text; };
            const [status] = await app.getHubStatus();
            assert.equal(status.failedPolls, 1);
            assert.doesNotMatch(JSON.stringify(status), new RegExp(HUB.password));
            return status.problem;
        };
        assert.equal(await problem('Authentication failed'), 'credentials');
        assert.equal(await problem(new Error('getaddrinfo ENOTFOUND')), 'network');
        assert.equal(await problem('status code failed!!'), 'server');
        assert.equal(await problem(null), 'none');
        assert.equal(await problem('Unsupported authentication method. Supported authentication schemes: Digest'), 'credentials');
        assert.equal(await problem(null, '[]'), 'server');
        assert.equal(await problem(null, ''), 'server');
    });
});
