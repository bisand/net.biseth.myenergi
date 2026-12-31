/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A small stand-in for the Homey runtime. The "homey" module only exists on a
 * Homey, so require('homey') is pointed at this file while the tests run.
 * Import this file before any driver or device.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('node:module');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: any[]) {
    return request === 'homey' ? __filename : resolveFilename.call(this, request, ...rest);
};

/** Read a JSON file of the project. Tests run from the project root. */
export function readProjectJson(...path: string[]): any {
    const file = join(process.cwd(), ...path);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

/** Like homey.__ in English, but a key which does not exist fails the test. */
export function translate(key: string, tokens: { [name: string]: unknown } = {}): string {
    const text = key.split('.').reduce((node, part) => node?.[part], readProjectJson('locales', 'en.json'));
    if (typeof text !== 'string')
        throw new Error(`Unknown translation key: ${key}`);
    return text.replace(/__(\w+?)__/g, (match, name) => `${tokens[name] ?? match}`);
}

export type CardType = 'triggers' | 'conditions' | 'actions';

/** The ids of the flow cards a driver declares. */
export function declaredCards(driverId: string, type: CardType): string[] {
    const flow = readProjectJson('drivers', driverId, 'driver.flow.compose.json') ?? {};
    return (flow[type] ?? []).map((card: any) => card.id);
}

export function driverIds(): string[] {
    return readdirSync(join(process.cwd(), 'drivers'));
}

export class FlowCard {
    public runListener?: (args: any, state?: any) => any;
    public autocompleteListeners: { [name: string]: (query: string, args: any) => any } = {};
    public triggered: { device: any; tokens: any; state: any }[] = [];

    constructor(public readonly id: string) { }

    public registerRunListener(listener: (args: any, state?: any) => any) {
        this.runListener = listener;
        return this;
    }

    public registerArgumentAutocompleteListener(name: string, listener: (query: string, args: any) => any) {
        this.autocompleteListeners[name] = listener;
        return this;
    }

    public async trigger(device: any, tokens?: any, state?: any) {
        this.triggered.push({ device, tokens, state });
    }

    /** Run the card the way a flow does. */
    public async run(args: any, state: any = {}) {
        if (!this.runListener)
            throw new Error(`Flow card ${this.id} has no run listener`);
        return this.runListener(args, state);
    }
}

export class FlowManager {
    public readonly cards = new Map<string, FlowCard>();

    public card(type: CardType, id: string): FlowCard {
        // Like Homey, refuse a card that no driver declares.
        if (!driverIds().some(driver => declaredCards(driver, type).includes(id)))
            throw new Error(`Invalid flow card id: ${id}`);
        const key = `${type}/${id}`;
        let card = this.cards.get(key);
        if (!card) {
            card = new FlowCard(id);
            this.cards.set(key, card);
        }
        return card;
    }

    public getDeviceTriggerCard(id: string) { return this.card('triggers', id); }
    public getConditionCard(id: string) { return this.card('conditions', id); }
    public getActionCard(id: string) { return this.card('actions', id); }
}

/** Collects what is logged, so tests stay quiet and can check for errors. */
class Loggable {
    public readonly errors: unknown[] = [];
    public homey!: any;

    public log: (...message: unknown[]) => void = () => { };
    declare public readonly error: (...message: unknown[]) => void;

    // Read-only, so that a test fails if the app replaces an SDK method.
    constructor() {
        Object.defineProperty(this, 'error', {
            value: (...message: unknown[]): void => {
                this.errors.push(message.length === 1 ? message[0] : message);
            },
        });
    }
}

export class App extends Loggable { }

export class Driver extends Loggable {
    public manifest: any = {};
    public async ready(): Promise<void> { }
}

export class Device extends Loggable {
    public driver!: any;
    public data: any = {};
    public store: { [key: string]: unknown } = {};
    public settings: { [key: string]: unknown } = {};
    public capabilityValues = new Map<string, unknown>();
    public capabilityListeners: { [name: string]: (value?: any, opts?: any) => any } = {};
    public capabilityOptions: { [name: string]: unknown } = {};
    public deviceClass = 'other';
    public energy: unknown = undefined;
    public available = true;

    public getData() { return this.data; }
    public getStoreValue(key: string) { return this.store[key] ?? null; }
    public async setStoreValue(key: string, value: unknown) { this.store[key] = value; }
    public getSettings() { return { ...this.settings }; }
    public async setSettings(settings: object) { Object.assign(this.settings, settings); }
    public getCapabilities() { return [...this.capabilityValues.keys()]; }
    public hasCapability(name: string) { return this.capabilityValues.has(name); }
    public getCapabilityValue(name: string): any { return this.capabilityValues.get(name) ?? null; }

    public async setCapabilityValue(name: string, value: unknown) {
        if (!this.capabilityValues.has(name))
            throw new Error(`Invalid Capability: ${name}`);
        this.capabilityValues.set(name, value);
    }

    public async addCapability(name: string) {
        if (!this.capabilityValues.has(name))
            this.capabilityValues.set(name, null);
    }

    public async removeCapability(name: string) { this.capabilityValues.delete(name); }

    public registerCapabilityListener(name: string, listener: (value?: any, opts?: any) => any) {
        this.capabilityListeners[name] = listener;
    }

    public async setCapabilityOptions(name: string, options: unknown) { this.capabilityOptions[name] = options; }
    public getClass() { return this.deviceClass; }
    public async setClass(value: string) { this.deviceClass = value; }
    public getEnergy() { return this.energy; }
    public async setEnergy(value: unknown) { this.energy = value; }
    public getAvailable() { return this.available; }
    public async setAvailable() { this.available = true; }
    public async setUnavailable() { this.available = false; }
}

// app.ts imports the module's default export.
export default { App, Driver, Device };
