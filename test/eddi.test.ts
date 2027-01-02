import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDevice, createHomey, FakeHomey, flush, SERIAL, useFakeClock } from './support/harness';
import { getFakeEddiData } from '../tools';

function status(changes: object = {}) {
    return {
        ...getFakeEddiData(), sno: SERIAL,
        ectt1: 'Internal Load', ectp1: 0, ectt2: 'Grid', ectp2: 0, ectt3: 'None', ectp3: 0,
        gen: 0, div: 0, grd: 0, vol: 2300, frq: 50, sta: 1, hno: 1, tp1: 50, tp2: 127,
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
    createDevice(fake, 'eddi', { status: status(), ...options });

describe('Eddi power', () => {
    it('reports grid power as house meter and diverted power as heater', async () => {
        const data = status({ grd: 1500, div: 800 });
        const meter = await start({ status: data });
        assert.equal(meter.device.getCapabilityValue('measure_power'), 1500);
        fake = createHomey();
        const heater = await start({ status: data, settings: { energyRole: 'heater' } });
        assert.equal(heater.device.getCapabilityValue('measure_power'), 800);
    });

    it('calculates the current of each CT', async () => {
        const { device } = await start({ status: status({ ectp1: 2300 }) });
        assert.equal(device.getCapabilityValue('measure_current_ct1'), 10);
        assert.deepEqual(device.errors, []);
    });

    it('shows no temperature for a probe that is not connected', async () => {
        const { device } = await start({ status: status({ tp1: -1, tp2: 45 }) });
        assert.equal(device.getCapabilityValue('measure_temperature.tp1'), null);
        assert.equal(device.getCapabilityValue('measure_temperature.tp2'), 45);
    });

    it('shows which heater is on', async () => {
        const { device } = await start({ status: status({ sta: 3, hno: 2, ht1: 'Tank', ht2: 'Pool' }) });
        assert.equal(device.getCapabilityValue('heater_1_name'), 'Tank: OFF');
        assert.equal(device.getCapabilityValue('heater_2_name'), 'Pool: ON');
    });
});

describe('Eddi energy', () => {
    it('counts the selected CTs minus generation in the total in manual mode', async () => {
        const data = status({ ectp1: 3600, ectp2: 1800, gen: 720, div: 360 });
        const { device } = await start({ status: data, settings: { powerCalculationMode: 'manual', includeCT2: false, includeCT3: false } });
        // The meters start from the first status, so publish twice.
        await fake.publish('eddi', data);
        clock.advance(100);
        await fake.publish('eddi', data);
        const value = (name: string) => Number(device.getCapabilityValue(name).toFixed(6));
        assert.equal(value('meter_power_ct1'), 0.1);
        assert.equal(value('meter_power_ct2'), 0.05);
        assert.equal(value('meter_power_generated'), 0.02);
        assert.equal(value('meter_power_diverted'), 0.01);
        // CT2 is not selected, so only CT1 counts.
        assert.equal(value('meter_power'), 0.08);
    });

    it('counts the energy from and to the grid in automatic mode', async () => {
        const data = status({ grd: 3600, gen: 7200, ectp1: 500 });
        const { device } = await start({ status: data });
        await fake.publish('eddi', data);
        clock.advance(100);
        await fake.publish('eddi', data);
        const value = (name: string) => Number(device.getCapabilityValue(name).toFixed(6));
        assert.equal(value('meter_power'), 0.1);
        assert.equal(value('meter_power.imported'), 0.1);
        assert.equal(value('meter_power.exported'), 0);

        const exporting = status({ grd: -3600 });
        await fake.publish('eddi', exporting);
        clock.advance(100);
        await fake.publish('eddi', exporting);
        assert.equal(value('meter_power.imported'), 0.1);
        assert.equal(value('meter_power.exported'), 0.1);
        assert.equal(value('meter_power'), 0);

        await device.resetTotalMeters();
        assert.equal(value('meter_power.imported'), 0);
        assert.equal(value('meter_power.exported'), 0);
    });

    it('lets Homey Energy read the grid meters, but the total in manual mode', async () => {
        const automatic = await start();
        assert.equal((automatic.device.getEnergy() as Record<string, string>).cumulativeImportedCapability, 'meter_power.imported');
        assert.equal((automatic.device.getEnergy() as Record<string, string>).cumulativeExportedCapability, 'meter_power.exported');
        fake = createHomey();
        const manual = await start({ settings: { powerCalculationMode: 'manual' } });
        assert.equal((manual.device.getEnergy() as Record<string, string>).cumulativeImportedCapability, 'meter_power');
    });
});

describe('Eddi heater energy', () => {
    it('counts the diverted energy in the total as a heater', async () => {
        // The CTs and the solar panels say something else than the heater does.
        const data = status({ ectp1: 500, gen: 3600, div: 1800 });
        const { device } = await start({ status: data, settings: { energyRole: 'heater' } });
        await fake.publish('eddi', data);
        clock.advance(100);
        await fake.publish('eddi', data);
        assert.equal(Number(device.getCapabilityValue('meter_power').toFixed(6)), 0.05);
    });
});

describe('Eddi without data at start', () => {
    it('writes no values until the hub answers', async () => {
        const { device } = await start({ status: undefined });
        assert.equal(device.getCapabilityValue('onoff'), null);
        assert.equal(device.getCapabilityValue('heater_status'), null);
        assert.equal(device.getCapabilityValue('measure_power'), null);
        await fake.publish('eddi', status({ grd: 1500 }));
        assert.equal(device.getCapabilityValue('measure_power'), 1500);
        assert.deepEqual(device.errors, []);
    });

    it('starts no temperature flow for the first reading', async () => {
        await start({ status: undefined });
        const card = fake.flow.getDeviceTriggerCard('eddi_temperature_changed');
        await fake.publish('eddi', status());
        assert.equal(card.triggered.length, 0);
        await fake.publish('eddi', status({ tp1: 51 }));
        assert.equal(card.triggered.length, 1);
    });
});

describe('Eddi switched on', () => {
    it('does not keep showing stopped', async () => {
        const { device } = await start({ status: status({ sta: 6 }) });
        await fake.publish('eddi', status({ sta: 6 }));
        await device.onCapabilityOnoff(true, {});
        assert.equal(device.getCapabilityValue('heater_status'), '1');
    });

    const shown = (device: Awaited<ReturnType<typeof start>>['device']) =>
        [device.getCapabilityValue('onoff'), device.getCapabilityValue('heater_status')];

    it('stays on when the next status is still old', async () => {
        const { device } = await start({ status: status({ sta: 6 }) });
        await device.onCapabilityOnoff(true, {});
        await fake.publish('eddi', status({ sta: 6 }));
        assert.deepEqual(shown(device), [true, '1']);
    });

    it('stays off when the next status is still old', async () => {
        const { device } = await start({ status: status({ sta: 3 }) });
        await device.onCapabilityOnoff(false, {});
        await fake.publish('eddi', status({ sta: 3 }));
        assert.deepEqual(shown(device), [false, '6']);
        assert.equal(device.getCapabilityValue('heater_1_name'), 'Tank 1: OFF');
    });

    it('follows the status again after a while', async () => {
        const { device } = await start({ status: status({ sta: 6 }) });
        await device.onCapabilityOnoff(true, {});
        clock.advance(31);
        await fake.publish('eddi', status({ sta: 6 }));
        assert.deepEqual(shown(device), [false, '6']);
    });
});

describe('Eddi flow cards', () => {
    it('triggers when a probe reports a new temperature', async () => {
        await start();
        const card = fake.flow.getDeviceTriggerCard('eddi_temperature_changed');
        await fake.publish('eddi', status());
        assert.equal(card.triggered.length, 0);
        await fake.publish('eddi', status({ tp1: 51 }));
        assert.deepEqual(card.triggered.map(t => [t.tokens, t.state]), [[{ temperature: 51 }, { probe: '1' }]]);
        // Only the flow for the same probe runs.
        assert.equal(await card.run({ probe: '1' }, { probe: '1' }), true);
        assert.equal(await card.run({ probe: '2' }, { probe: '1' }), false);
    });

    it('starts a boost for the chosen time, or one hour', async () => {
        const { device } = await start();
        const card = fake.flow.getActionCard('start_eddi_boost');
        await card.run({ device, heater: '2', duration: 15 * 60000 });
        await card.run({ device, heater: '1' });
        assert.deepEqual(fake.hub.callsTo('setEddiBoost').map(args => args.slice(2)), [[15], [60]]);
    });

    it('stops a boost', async () => {
        const { device } = await start();
        await fake.flow.getActionCard('stop_eddi_boost').run({ device, heater: '1' });
        assert.equal(fake.hub.callsTo('setEddiBoost').length, 1);
    });

    it('reports a boost that myenergi refuses', async () => {
        const { device } = await start();
        fake.hub.answers.setEddiBoost = () => ({ status: -1 });
        await assert.rejects(fake.flow.getActionCard('start_eddi_boost').run({ device, heater: '1' }), /heater 1 failed/);
    });

    it('resets the energy meter', async () => {
        const { device } = await start();
        await device.setCapabilityValue('meter_power', 42);
        await fake.flow.getActionCard('reset_energy_meter_eddi').run({ device });
        await flush();
        assert.equal(device.getCapabilityValue('meter_power'), 0);
    });
});

describe('Eddi heating flow cards', () => {
    const count = (id: string) => fake.flow.getDeviceTriggerCard(id).triggered.length;
    const counts = () => ['eddi_heating_started', 'eddi_heating_stopped', 'eddi_max_temperature_reached'].map(count);

    async function report(sta: number) {
        await fake.publish('eddi', status({ sta }));
        await flush();
    }

    it('starts the triggers when heating starts, stops and reaches maximum temperature', async () => {
        await start({ status: status({ sta: 3 }) });
        await report(3);
        await report(4);
        assert.deepEqual(counts(), [0, 0, 0]);
        await report(5);
        assert.deepEqual(counts(), [0, 1, 1]);
        await report(5);
        await report(3);
        assert.deepEqual(counts(), [1, 1, 1]);
    });

    it('waits for the hub to report a stop made in Homey', async () => {
        const { device } = await start({ status: status({ sta: 3 }) });
        fake.hub.answers.setEddiMode = () => ({ status: 0 });
        await device.onCapabilityOnoff(false, {});
        await report(3);
        assert.deepEqual(counts(), [0, 0, 0]);
        clock.advance(31);
        await report(6);
        assert.deepEqual(counts(), [0, 1, 0]);
    });

    it('tells in a condition if the Eddi is heating', async () => {
        const { device } = await start({ status: status({ sta: 4 }) });
        const condition = fake.flow.getConditionCard('eddi_is_heating');
        assert.equal(await condition.run({ device }), true);
        await report(1);
        assert.equal(await condition.run({ device }), false);
    });

    it('gives an error from the condition until the hub has answered', async () => {
        const { device } = await start({ status: null });
        await assert.rejects(fake.flow.getConditionCard('eddi_is_heating').run({ device }));
    });
});
