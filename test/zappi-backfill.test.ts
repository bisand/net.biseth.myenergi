import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDevice, createHomey, FakeHomey, flush, SERIAL, useFakeClock } from './support/harness';
import { getFakeZappiData } from '../tools';

function status() {
    return {
        ...getFakeZappiData(), sno: SERIAL, 
        ectt1: 'Internal Load', ectp1: 0, ectt2: 'Grid', ectp2: 0, ectp3: 0,
        vol: 2300, frq: 50, pst: 'B1', sta: 1, zmo: 2, lck: 0, che: 0, bsm: 0, bss: 0, mgl: 50,
    };
}

/** One kWh of charging in every hour that is asked for. */
function history(_id: string, year: number, month: number, day: number, startHour = 0, noHours = 24) {
    return Array.from({ length: noHours }, (_, i) => ({ yr: year, mon: month, dom: day, hr: startHour + i, h1d: 1800000, h1b: 1800000 }));
}

let clock: ReturnType<typeof useFakeClock>;
let fake: FakeHomey;
beforeEach(() => {
    clock = useFakeClock('2026-06-15T12:30:00Z');
    fake = createHomey();
    fake.hub.answers.getDayHourHistory = history;
});
afterEach(() => clock.restore());

const start = (backfillEnergy = true) =>
    createDevice(fake, 'zappi', { status: status(), settings: { backfillEnergy } });

async function report() {
    await fake.publish('zappi', status());
    await flush();
}

const HOUR = 3600;

describe('Zappi energy after an outage', () => {
    it('adds the whole hours of the outage, once', async () => {
        const { device } = await start();
        const before = device.getCapabilityValue('meter_power') || 0;
        clock.advance(5 * HOUR);
        await report();
        // 13:00 to 17:00. The half hours at the ends are left out.
        assert.equal(device.getCapabilityValue('meter_power') - before, 4);
        clock.advance(60);
        await report();
        assert.equal(device.getCapabilityValue('meter_power') - before, 4);
        assert.deepEqual(device.store.energyGaps, []);
    });

    it('asks day by day for an outage over midnight', async () => {
        const { device } = await start();
        clock.advance(24 * HOUR);
        await report();
        assert.equal(device.getCapabilityValue('meter_power'), 23);
    });

    it('does nothing when the setting is off', async () => {
        const { device } = await start(false);
        clock.advance(5 * HOUR);
        await report();
        assert.equal(device.getCapabilityValue('meter_power') || 0, 0);
        assert.equal(device.store.energyGaps, undefined);
        assert.equal(device.store.energyCountedUntil, undefined);
    });

    it('tries again when myenergi gives no history', async () => {
        fake.hub.answers.getDayHourHistory = () => [];
        const { device } = await start();
        clock.advance(5 * HOUR);
        await report();
        assert.equal((device.store.energyGaps as unknown[]).length, 1);
        fake.hub.answers.getDayHourHistory = history;
        clock.advance(16 * 60);
        await report();
        assert.equal(device.getCapabilityValue('meter_power'), 4);
    });

    it('only fills in from a reset made during the outage', async () => {
        const { device } = await start();
        // 12:30 to 17:30, with a reset at 15:00.
        clock.advance(2.5 * HOUR);
        await fake.flow.getActionCard('reset_energy_meter_zappi').run({ device });
        clock.advance(2.5 * HOUR);
        await report();
        assert.equal(device.getCapabilityValue('meter_power'), 2);
    });

    it('forgets the time and the gaps when the setting is turned off', async () => {
        fake.hub.answers.getDayHourHistory = () => [];
        const { device } = await start();
        clock.advance(5 * HOUR);
        await report();
        device.settings.backfillEnergy = false;
        await report();
        assert.equal(device.store.energyCountedUntil, null);
        assert.deepEqual(device.store.energyGaps, []);
        clock.advance(5 * HOUR);
        device.settings.backfillEnergy = true;
        fake.hub.answers.getDayHourHistory = history;
        await report();
        assert.equal(device.getCapabilityValue('meter_power') || 0, 0);
    });

    it('fills in nothing after a reset of the meter', async () => {
        fake.hub.answers.getDayHourHistory = () => [];
        const { device } = await start();
        clock.advance(5 * HOUR);
        await report();
        await fake.flow.getActionCard('reset_energy_meter_zappi').run({ device });
        fake.hub.answers.getDayHourHistory = history;
        clock.advance(16 * 60);
        await report();
        assert.equal(device.getCapabilityValue('meter_power') || 0, 0);
    });
});
