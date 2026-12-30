/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CLIENT_ID, createDevice, createHomey, FakeHomey, SERIAL, flush, useFakeClock } from './support/harness';
import { getFakeLibbiData } from '../tools';

function status(changes: object = {}) {
    return { ...getFakeLibbiData(), sno: SERIAL, soc: 60, sta: 5, lmo: 'BALANCE', div: 0, gen: 0, vol: 2300, ...changes };
}

let clock: ReturnType<typeof useFakeClock>;
let fake: FakeHomey;
beforeEach(() => {
    clock = useFakeClock();
    fake = createHomey();
});
afterEach(() => clock.restore());

const start = (options: Parameters<typeof createDevice>[2] = {}) =>
    createDevice(fake, 'libbi', { status: status(), ...options });

/** A Libbi on a hub with an account sign-in. */
function startWithAccount() {
    fake = createHomey({ account: true });
    return start({ capabilities: driver => [...driver.capabilities, ...driver.accountCapabilities] });
}

const round = (value: number) => Number(value.toFixed(6));

describe('Libbi', () => {
    it('shows the battery level, state and mode', async () => {
        const { device } = await start({ status: status({ lmo: 'STOP', sta: 6 }) });
        assert.equal(device.getCapabilityValue('measure_battery'), 60);
        assert.equal(device.getCapabilityValue('libbi_status'), 'Discharging');
        assert.equal(device.getCapabilityValue('battery_charging_state'), 'discharging');
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'STOP');
        assert.deepEqual(device.errors, []);
    });

    it('shows the code of an unknown state', async () => {
        const { device } = await start({ status: status({ sta: 199 }) });
        assert.equal(device.getCapabilityValue('libbi_status'), 'Code 199');
        assert.equal(device.getCapabilityValue('battery_charging_state'), 'idle');
    });

    it('counts charged and discharged energy apart', async () => {
        const { device } = await start({ status: status({ div: 3600 }) });
        clock.advance(100);
        await fake.publish('libbi', status({ div: 3600 }));
        assert.equal(round(device.getCapabilityValue('meter_power.charged')), 0.1);
        clock.advance(100);
        await fake.publish('libbi', status({ div: -3600, sta: 6 }));
        // The battery changed direction halfway through the interval.
        assert.equal(round(device.getCapabilityValue('meter_power.discharged')), 0.025);
        assert.equal(round(device.getCapabilityValue('meter_power.charged')), 0.125);
    });

    it('splits an interval where the battery changes direction', async () => {
        const { device } = await start({ status: status({ div: 3000 }) });
        await fake.publish('libbi', status({ div: 3000 }));
        const charged = device.getCapabilityValue('meter_power.charged');
        clock.advance(60);
        await fake.publish('libbi', status({ div: -3000, sta: 6 }));
        assert.equal(round(device.getCapabilityValue('meter_power.charged') - charged), 0.0125);
        assert.equal(round(device.getCapabilityValue('meter_power.discharged')), 0.0125);
    });

    it('removes the account capabilities when the hub has no account sign-in', async () => {
        const { device } = await start({ capabilities: driver => [...driver.capabilities, ...driver.accountCapabilities] });
        assert.equal(device.hasCapability('libbi_charge_from_grid'), false);
        assert.equal(device.hasCapability('libbi_charge_target'), false);
    });

    it('keeps the account capabilities while the hub is not in the settings', async () => {
        delete (fake.homey.app.clients as { [id: string]: unknown })[CLIENT_ID];
        const { device } = await start({ capabilities: driver => [...driver.capabilities, ...driver.accountCapabilities] });
        await fake.publish('libbi', status());
        assert.equal(device.hasCapability('libbi_charge_from_grid'), true);
        assert.equal(device.hasCapability('libbi_charge_target'), true);
    });

    it('does not count negative generation on the solar device', async () => {
        const { device } = await start({
            status: status({ gen: -20 }),
            data: { type: 'solar' },
            capabilities: driver => driver.solarCapabilities,
        });
        assert.equal(device.getClass(), 'solarpanel');
        clock.advance(100);
        await fake.publish('libbi', status({ gen: -20 }));
        assert.equal(device.getCapabilityValue('meter_power'), 0);
        clock.advance(100);
        await fake.publish('libbi', status({ gen: 3600 }));
        assert.equal(round(device.getCapabilityValue('meter_power')), 0.05);
    });
});

describe('Libbi flow cards', () => {
    it('starts the status trigger when the status changes', async () => {
        await start();
        const triggered = () => fake.flow.getDeviceTriggerCard('libbi_status_changed').triggered;
        await fake.publish('libbi', status());
        await flush();
        assert.equal(triggered().length, 0);
        await fake.publish('libbi', status({ sta: 6 }));
        await fake.publish('libbi', status({ sta: 6 }));
        await flush();
        assert.deepEqual(triggered().map(t => t.tokens), [{ libbi_status: 'Discharging' }]);
    });

    it('tells in a condition which mode the Libbi is in', async () => {
        const { device } = await start({ status: status({ lmo: 'STOP' }) });
        const condition = fake.flow.getConditionCard('libbi_mode_is');
        assert.equal(await condition.run({ device, libbi_mode: 'STOP' }), true);
        assert.equal(await condition.run({ device, libbi_mode: 'NORMAL' }), false);
    });

    it('gives an error from the mode condition until the hub has answered', async () => {
        const { device } = await start({ status: null });
        await assert.rejects(fake.flow.getConditionCard('libbi_mode_is').run({ device, libbi_mode: 'NORMAL' }));
    });

    it('sets the mode', async () => {
        const { device } = await start();
        await fake.flow.getActionCard('set_libbi_mode').run({ device, libbi_mode: 'EXPORT' });
        assert.equal(fake.hub.callsTo('setLibbiMode').length, 1);
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'EXPORT');
    });

    it('keeps a new mode when the next status still has the old one', async () => {
        const { device } = await start();
        fake.hub.answers.setLibbiMode = () => ({ status: 0 });
        await device.setMode('STOP');
        await fake.publish('libbi', status());
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'STOP');
        clock.advance(31);
        await fake.publish('libbi', status());
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'NORMAL');
    });

    it('sends an experimental mode, and shows only what the Libbi reports', async () => {
        const { device } = await start();
        const send = (libbi_mode: string) => fake.flow.getActionCard('set_libbi_mode').run({ device, libbi_mode });
        await send('CAPTURE');
        await send('MATCH');
        await send('CHARGE');
        assert.deepEqual(fake.hub.callsTo('setLibbiMode'), [[SERIAL, 2], [SERIAL, 3], [SERIAL, 4]]);
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'NORMAL');
        await fake.publish('libbi', status({ lmo: 'CHARGE' }));
        assert.equal(device.getCapabilityValue('libbi_mode_selector'), 'CHARGE');
    });

    it('fails when myenergi refuses an experimental mode', async () => {
        const { device } = await start();
        fake.hub.answers.setLibbiMode = () => ({ status: -2 });
        await assert.rejects(fake.flow.getActionCard('set_libbi_mode').run({ device, libbi_mode: 'MATCH' }), /failed/);
    });

    it('refuses the experimental modes and unknown modes outside the flow card', async () => {
        const { device } = await start();
        await assert.rejects(device.setMode('MATCH'), /can not be set/);
        await assert.rejects(device.setMode('OTHER', true), /can not be set/);
        assert.equal(fake.hub.callsTo('setLibbiMode').length, 0);
    });

    it('turns charge from grid on, and the condition follows', async () => {
        const { device } = await startWithAccount();
        const condition = fake.flow.getConditionCard('libbi_charge_from_grid_enabled');
        assert.equal(await condition.run({ device }), false);
        await fake.flow.getActionCard('set_libbi_charge_from_grid').run({ device, charge_from_grid: 'on' });
        assert.deepEqual(fake.account.callsTo('setLibbiChargeFromGrid'), [[SERIAL, true]]);
        assert.equal(await condition.run({ device }), true);
    });

    it('sends the charge target in Wh', async () => {
        const { device } = await startWithAccount();
        await fake.flow.getActionCard('set_libbi_charge_target').run({ device, charge_target: 7.5 });
        assert.deepEqual(fake.account.callsTo('setLibbiChargeTarget'), [[SERIAL, 7500]]);
    });

    it('saves the cheap periods on the dual rate tariff of the hub', async () => {
        const { device } = await startWithAccount();
        fake.account.answers.getHubs = () => [{ serialNo: 12345678, hubId: 'hub-1' }];
        fake.account.answers.getDualTariff = () => [{ energySetupId: 'setup-1' }];
        fake.account.answers.saveDualTariff = () => ({});
        await fake.flow.getActionCard('set_libbi_cheap_tariff_periods')
            .run({ device, periods: '00:00-06:00', cheap_price: 1, normal_price: 3 });
        const [[[tariff]]] = fake.account.callsTo('saveDualTariff') as any;
        assert.equal(tariff.energySetupId, 'setup-1');
        assert.deepEqual(tariff.tariffs, [
            { fromMinutes: 0, toMinutes: 360, price: 1 },
            { fromMinutes: 360, toMinutes: 1440, price: 3 },
        ]);
    });

    it('asks for the account sign-in', async () => {
        const { device } = await start();
        await assert.rejects(fake.flow.getActionCard('set_libbi_charge_target').run({ device, charge_target: 5 }), /account/);
    });
});
