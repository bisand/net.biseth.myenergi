import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDevice, createHomey, FakeHomey, SERIAL, useFakeClock } from './support/harness';

/** A Harvi report made at the current time of the test clock. */
function status(changes: object = {}) {
    const now = new Date();
    return {
        sno: SERIAL,
        dat: `${now.getUTCDate()}-${now.getUTCMonth() + 1}-${now.getUTCFullYear()}`,
        tim: `${now.getUTCHours()}:${now.getUTCMinutes()}:${now.getUTCSeconds()}`,
        ectp1: 0, ectp2: 0, ectp3: 0, ectt1: 'Grid', ectt2: 'Grid', ectt3: 'Grid',
        ...changes,
    };
}

let clock: ReturnType<typeof useFakeClock>;
let fake: FakeHomey;
beforeEach(() => {
    clock = useFakeClock();
    fake = createHomey();
});
afterEach(() => clock.restore());

const start = (options: Parameters<typeof createDevice>[2] = {}) =>
    createDevice(fake, 'harvi', { status: status(), ...options });

describe('Harvi without data at start', () => {
    it('writes no values until the hub answers', async () => {
        const { device } = await start({ status: undefined });
        assert.equal(device.getCapabilityValue('measure_power'), null);
        assert.equal(device.getCapabilityValue('ct1_type'), null);
        await fake.publish('harvi', status({ ectp1: 100 }));
        assert.equal(device.getCapabilityValue('measure_power'), 100);
        assert.deepEqual(device.errors, []);
    });
});

describe('Harvi with old data at start', () => {
    it('still shows the CT types', async () => {
        const { device } = await start({ status: status({ tim: '1:00:00', ectp1: 100 }) });
        assert.equal(device.getCapabilityValue('measure_power'), 0);
        assert.equal(device.getCapabilityValue('ct1_type'), 'Grid');
    });
});

describe('Harvi', () => {
    it('adds all CTs in automatic mode', async () => {
        const { device } = await start({ status: status({ ectp1: 100, ectp2: 200, ectp3: 300 }) });
        assert.equal(device.getCapabilityValue('measure_power'), 600);
        assert.deepEqual(device.errors, []);
    });

    it('adds the chosen CTs in manual mode', async () => {
        const { device } = await start({
            status: status({ ectp1: 100, ectp2: 200, ectp3: 300 }),
            settings: { powerCalculationMode: 'manual', includeCT1: true, includeCT2: false, includeCT3: true },
        });
        assert.equal(device.getCapabilityValue('measure_power'), 400);
    });

    it('hides negative power when the setting says so', async () => {
        const { device } = await start({ status: status({ ectp1: -500 }), settings: { showNegativeValues: false } });
        assert.equal(device.getCapabilityValue('measure_power'), 0);
    });

    it('keeps imported and exported energy apart', async () => {
        const { device } = await start({ status: status({ ectp1: 3600 }) });
        clock.advance(100);
        await fake.publish('harvi', status({ ectp1: 3600 }));
        assert.equal(device.getCapabilityValue('meter_power.imported'), 0.1);
        clock.advance(100);
        await fake.publish('harvi', status({ ectp1: -3600 }));
        clock.advance(100);
        await fake.publish('harvi', status({ ectp1: -3600 }));
        assert.equal(Number(device.getCapabilityValue('meter_power.imported').toFixed(6)), 0.125);
        assert.equal(Number(device.getCapabilityValue('meter_power.exported').toFixed(6)), 0.125);
    });

    it('reports zero power for old data', async () => {
        const old = status({ ectp1: 900 });
        const { device } = await start({ status: old });
        clock.advance(16 * 60);
        await fake.publish('harvi', old);
        assert.equal(device.getCapabilityValue('measure_power'), 0);
        assert.equal(device.getCapabilityValue('measure_power_ct1'), 0);
    });

    it('becomes a solar panel when the setting says so', async () => {
        const { device } = await start({ settings: { energyRole: 'solarpanel' } });
        assert.equal(device.getClass(), 'solarpanel');
        assert.deepEqual(device.getEnergy(), { meterPowerExportedCapability: 'meter_power' });
    });

    it('resets all energy meters from the flow card', async () => {
        const { device } = await start();
        const meters = ['meter_power', 'meter_power.imported', 'meter_power.exported'];
        for (const meter of meters)
            await device.setCapabilityValue(meter, 7);
        await fake.flow.getActionCard('reset_energy_meter_harvi').run({ device });
        assert.deepEqual(meters.map(meter => device.getCapabilityValue(meter)), [0, 0, 0]);
    });
});
