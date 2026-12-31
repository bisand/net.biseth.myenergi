/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Start real drivers and devices against the fake Homey and the fake myenergi
 * services.
 */
import { Device, FlowManager, readProjectJson, translate } from './homey';
import { ErrorLog } from '../../services/errorLog';
import { MyEnergiFake } from '../../services/MyEnergiFake';
import { MyEnergiAccountFake } from '../../services/MyEnergiAccountFake';

export const CLIENT_ID = 'client_hub_12345678';
export const SERIAL = '10000001';

const RealDate = Date;
let now = 0;

class FakeDate extends RealDate {
    constructor(...args: any[]) {
        if (args.length === 0)
            super(now);
        else
            super(...(args as [number]));
    }

    public static now(): number {
        return now;
    }
}

/** Stop the clock at a known time, so energy calculations are exact. */
export function useFakeClock(start = '2026-06-15T12:00:00Z') {
    now = RealDate.parse(start);
    globalThis.Date = FakeDate as DateConstructor;
    return {
        advance(seconds: number) { now += seconds * 1000; },
        restore() { globalThis.Date = RealDate; },
    };
}

/** Wait for work that was started but not awaited, like flow triggers. */
export function flush(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

export interface Call {
    method: string;
    args: any[];
}

/**
 * Record the calls to a fake service and keep its logging quiet. A method that
 * the fake does not override would reach the real myenergi servers, so it
 * fails unless the test gives its own answer.
 */
function record<T extends object>(fake: T) {
    const calls: Call[] = [];
    const answers: { [method: string]: (...args: any[]) => unknown } = {};
    const client = new Proxy(fake, {
        get(target, property) {
            const value = Reflect.get(target, property);
            const name = String(property);
            const isMethod = typeof value === 'function' || name in answers;
            if (!isMethod || name === 'constructor')
                return value;
            return (...args: any[]) => {
                calls.push({ method: name, args });
                if (name in answers)
                    return Promise.resolve(answers[name](...args));
                if (!Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(target), name))
                    return Promise.reject(new Error(`The fake service has no ${name}. Give an answer for it in the test.`));
                const log = console.log;
                console.log = () => { };
                try {
                    return (value as (...a: any[]) => unknown).apply(target, args);
                } finally {
                    console.log = log;
                }
            };
        },
    });
    return {
        client: client as T,
        answers,
        calls,
        callsTo: (method: string) => calls.filter(call => call.method === method).map(call => call.args),
    };
}

/** A fake app and Homey with one hub, and optionally an account sign-in. */
export function createHomey({ account = false } = {}) {
    const hub = record(new MyEnergiFake('12345678', 'key'));
    const accountService = record(new MyEnergiAccountFake('user@example.com', 'password'));
    const listeners: ((data: any) => void)[] = [];
    let status: { [type: string]: any[] } = {};
    const app = {
        clients: { [CLIENT_ID]: hub.client },
        accountClients: account ? { [CLIENT_ID]: accountService.client } : {},
        getMaxEnergyGapSeconds: () => 300,
        errorLog: new ErrorLog(),
        checkHubOfDevice: async () => { },
        getRecentStatus: async () => Object.entries(status).map(([type, devices]) => ({ [type]: devices })),
        registerDataUpdateCallback: (callback: (data: any) => void) => listeners.push(callback),
    };
    const flow = new FlowManager();
    const widgetListeners: { [setting: string]: (query: string) => Promise<unknown> } = {};
    const dashboards = {
        getWidget: () => ({
            registerSettingAutocompleteListener: (setting: string, listener: (query: string) => Promise<unknown>) => {
                widgetListeners[setting] = listener;
            },
        }),
    };
    return {
        homey: { app, flow, dashboards, clock: { getTimezone: () => 'Europe/Stockholm' }, __: translate },
        flow,
        widgetListeners,
        errorLog: app.errorLog,
        hub,
        account: accountService,
        /** The status a device reads when it starts. */
        setStatus(type: string, ...devices: any[]) { status = { [type]: devices }; },
        /** Deliver a new status, the way the app does after a poll. */
        async publish(type: string, ...devices: any[]) {
            listeners.forEach(listener => listener([{ [type]: devices }]));
            await flush();
        },
    };
}

export type FakeHomey = ReturnType<typeof createHomey>;

// The device and driver files end with "module.exports = <class>", so they are
// loaded with require.
function loadClass(driverId: string, file: 'device' | 'driver'): new () => any {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(`../../drivers/${driverId}/${file}`);
}

export async function createDriver(fake: FakeHomey, driverId: string) {
    const driver = new (loadClass(driverId, 'driver'))();
    driver.homey = fake.homey;
    driver.manifest = readProjectJson('drivers', driverId, 'driver.compose.json');
    await driver.onInit();
    return driver;
}

/** The setting values a newly paired device has. */
function defaultSettings(driverId: string): { [id: string]: unknown } {
    const settings: { [id: string]: unknown } = {};
    const read = (items: any[]) => items.forEach(item => {
        if (item.children)
            read(item.children);
        else
            settings[item.id] = item.value;
    });
    read(readProjectJson('drivers', driverId, 'driver.settings.compose.json') ?? []);
    return settings;
}

export interface DeviceOptions {
    /** Status from the hub when the device starts. */
    status?: any;
    settings?: { [id: string]: unknown };
    data?: { [key: string]: unknown };
    capabilities?: (driver: any) => string[];
    /** Called with the device just before it starts. */
    beforeInit?: (device: any) => void;
}

/** Pair and start a device, the way Homey does it. */
export async function createDevice(fake: FakeHomey, driverId: string, options: DeviceOptions = {}) {
    const driver = await createDriver(fake, driverId);
    if (options.status)
        fake.setStatus(driverId, options.status);

    const device = new (loadClass(driverId, 'device'))() as Device & { [key: string]: any };
    device.homey = fake.homey;
    device.driver = driver;
    device.data = { id: SERIAL, ...options.data };
    device.store = { myenergiClientId: CLIENT_ID };
    // Site and serial are filled in, so the device does not look them up.
    device.settings = {
        ...defaultSettings(driverId),
        siteName: 'Home',
        hubSerial: '12345678',
        [`${driverId}Serial`]: SERIAL,
        ...options.settings,
    };
    const capabilities: string[] = options.capabilities?.(driver) ?? driver.capabilities;
    capabilities.forEach(name => device.capabilityValues.set(name, null));

    options.beforeInit?.(device);
    await device.onInit();
    await flush();
    return { device, driver };
}
