/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDevice, createHomey, FakeHomey, flush, SERIAL, useFakeClock } from './support/harness';
import { getFakeEddiData, getFakeZappiData } from '../tools';
import { planCapabilityChanges } from '../services/syncCapabilities';

const zappi = (changes: object = {}) => ({ ...getFakeZappiData(), sno: SERIAL, ...changes });
const eddi = (changes: object = {}) => ({ ...getFakeEddiData(), sno: SERIAL, grd: 1500, div: 800, ...changes });

let clock: ReturnType<typeof useFakeClock>;
let fake: FakeHomey;
beforeEach(() => {
    clock = useFakeClock();
    fake = createHomey();
});
afterEach(() => clock.restore());

const changeSettings = (device: any, changes: object) => device.onSettings({
    oldSettings: device.getSettings(),
    newSettings: { ...device.getSettings(), ...changes },
    changedKeys: Object.keys(changes),
});

describe('capability changes', () => {
    it('only removes and adds what differs', () => {
        assert.deepEqual(planCapabilityChanges(['a', 'b', 'old'], ['a', 'b', 'new']), { remove: ['old'], add: ['new'] });
        assert.deepEqual(planCapabilityChanges(['b', 'a'], ['a', 'b']), { remove: [], add: [] });
    });

    it('moves ordered capabilities that are in the wrong order', () => {
        assert.deepEqual(planCapabilityChanges(['b', 'x'], ['a', 'b', 'x'], ['a', 'b']), { remove: ['b'], add: ['a', 'b'] });
    });

    it('leaves ignored capabilities alone', () => {
        assert.deepEqual(planCapabilityChanges(['a', 'keep'], ['a', 'other'], [], ['keep', 'other']), { remove: [], add: [] });
    });

    it('updates the capabilities of an older device at start', async () => {
        const { device } = await createDevice(fake, 'zappi', {
            status: zappi(),
            capabilities: () => ['onoff', 'obsolete'],
        });
        assert.equal(device.hasCapability('obsolete'), false);
        assert.equal(device.hasCapability('measure_power'), true);
        assert.equal(device.available, true);
    });

    it('reloads all capabilities and keeps their values', async () => {
        const { device, driver } = await createDevice(fake, 'zappi', { status: zappi() });
        await device.setCapabilityValue('meter_power', 42);
        await device.capabilityListeners['button.reload_capabilities']();
        await flush();
        assert.deepEqual(device.getCapabilities(), (driver as any).capabilities);
        assert.equal(device.getCapabilityValue('meter_power'), 42);
    });
});

describe('device life', () => {
    it('fills in missing site and serial settings', async () => {
        const { device } = await createDevice(fake, 'zappi', { status: zappi(), settings: { siteName: '' } });
        assert.equal(device.getSettings().siteName, 'Fake siteName');
        assert.equal(device.getSettings().zappiSerial, `Z${SERIAL}`);
    });

    it('sends a new name to myenergi', async () => {
        const { device } = await createDevice(fake, 'zappi', { status: zappi() });
        await device.onRenamed('Garage');
        assert.deepEqual(fake.hub.callsTo('setAppKey'), [[`Z${SERIAL}`, 'Garage']]);
    });

    it('does not update a device that was deleted while it started', async () => {
        let starting: any;
        fake.homey.app.getRecentStatus = async () => {
            await starting.onDeleted();
            return [{ eddi: [eddi()] }];
        };
        const { device } = await createDevice(fake, 'eddi', { beforeInit: created => starting = created });
        await fake.publish('eddi', eddi({ grd: 10 }));
        assert.equal(device.getCapabilityValue('measure_power'), 1500);
    });

    it('stops updating a deleted device', async () => {
        const { device } = await createDevice(fake, 'eddi', { status: eddi() });
        await device.onDeleted();
        await fake.publish('eddi', eddi({ grd: 10 }));
        assert.equal(device.getCapabilityValue('measure_power'), 1500);
    });
});

describe('capability buttons and switches', () => {
    it('turns the Zappi off when the mode selector says Off as text', async () => {
        const { device } = await createDevice(fake, 'zappi', { status: zappi() });
        await device.capabilityListeners.charge_mode_selector('4');
        assert.deepEqual(fake.hub.callsTo('setZappiChargeMode'), [[SERIAL, 4]]);
        assert.equal(device.getCapabilityValue('onoff'), false);
    });

    it('switches the Eddi', async () => {
        const { device } = await createDevice(fake, 'eddi', { status: eddi() });
        await device.capabilityListeners.onoff(false);
        assert.equal(fake.hub.callsTo('setEddiMode').length, 1);
        assert.equal(device.getCapabilityValue('onoff'), false);
    });

    it('resets the Eddi meters one by one', async () => {
        const { device } = await createDevice(fake, 'eddi', { status: eddi() });
        for (const name of ['', '_ct1', '_ct2', '_ct3', '_generated', '_diverted']) {
            await device.setCapabilityValue(`meter_power${name}`, 9);
            await device.capabilityListeners[`button.reset_meter${name}`]();
            assert.equal(device.getCapabilityValue(`meter_power${name}`), 0, name);
        }
    });
});

describe('settings changes on a running device', () => {
    it('switches the Eddi to the heater role', async () => {
        const { device } = await createDevice(fake, 'eddi', { status: eddi() });
        await changeSettings(device, { energyRole: 'heater' });
        assert.equal(device.getCapabilityValue('measure_power'), 800);
        assert.deepEqual(device.getEnergy(), { cumulative: false });
        clearTimeout(device._settingsTimeoutHandle);
    });

    it('adds the Eddi CT offset', async () => {
        const { device } = await createDevice(fake, 'eddi', { status: eddi() });
        await device.setCapabilityValue('meter_power_ct1', 1);
        await changeSettings(device, { energyOffsetCT1: 2 });
        assert.equal(device.getCapabilityValue('meter_power_ct1'), 3);
        clearTimeout(device._settingsTimeoutHandle);
    });

    it('uses the CTs chosen in manual mode, and back again', async () => {
        const data = zappi({ ectt1: 'Internal Load', ectp1: 2000, ectt2: 'Grid', ectp2: 500 });
        const { device } = await createDevice(fake, 'zappi', { status: data });
        await changeSettings(device, { powerCalculationMode: 'manual', includeCT2: true });
        await fake.publish('zappi', data);
        assert.equal(device.getCapabilityValue('measure_power'), 500);

        fake.hub.answers.getStatusZappi = () => data;
        await changeSettings(device, { powerCalculationMode: 'automatic' });
        await fake.publish('zappi', data);
        assert.equal(device.getCapabilityValue('measure_power'), 2000);
    });
});
