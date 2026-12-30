/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CLIENT_ID, createDevice, createHomey, FakeHomey, flush, SERIAL, useFakeClock } from './support/harness';
import { getFakeZappiData } from '../tools';
import { ZappiBoostModeText } from '../drivers/zappi/ZappiBoostModeText';

/** A Zappi with a connected car that is not charging. */
function status(changes: object = {}) {
    return {
        ...getFakeZappiData(), sno: SERIAL,
        ectt1: 'Internal Load', ectp1: 0, ectt2: 'Grid', ectp2: 0, ectp3: 0,
        vol: 2300, frq: 50, pst: 'B1', sta: 1, zmo: 2, lck: 0, che: 0, bsm: 0, bss: 0, mgl: 50,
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
    createDevice(fake, 'zappi', { status: status(), ...options });

const triggered = (id: string) => fake.flow.getDeviceTriggerCard(id).triggered;

describe('Zappi without data at start', () => {
    it('writes no values until the hub answers', async () => {
        const { device } = await start({ status: undefined });
        assert.equal(device.getCapabilityValue('charge_mode'), null);
        assert.equal(device.getCapabilityValue('onoff'), null);
        assert.equal(device.getCapabilityValue('ev_connected'), null);
        await fake.publish('zappi', status());
        assert.equal(device.getCapabilityValue('ev_connected'), true);
        assert.deepEqual(device.errors, []);
    });

    it('starts no flow for the first reading', async () => {
        await start({ status: undefined });
        await fake.publish('zappi', status({ pst: 'C2', sta: 3 }));
        for (const id of ['ev_connected', 'ev_disconnected', 'charging_started', 'charger_status_changed', 'charge_mode_changed', 'charger_locked'])
            assert.equal(triggered(id).length, 0, id);
        await fake.publish('zappi', status({ pst: 'A' }));
        assert.equal(triggered('ev_disconnected').length, 1);
    });
});

describe('Zappi power', () => {
    it('adds the CTs marked as internal load', async () => {
        const { device } = await start({ status: status({ ectp1: 2300, ectp2: 900, ectt3: 'Internal Load', ectp3: 460 }) });
        assert.equal(device.getCapabilityValue('measure_power'), 2760);
        assert.equal(device.getCapabilityValue('measure_voltage'), 230);
        // Two of the charger's clamps measure, so the car draws on two phases.
        assert.equal(device.getCapabilityValue('measure_current'), 6);
        assert.equal(device.getCapabilityValue('measure_power_ct2'), 900);
        assert.deepEqual(device.errors, []);
    });

    it('adds the chosen CTs in manual mode', async () => {
        const { device } = await start({
            status: status({ ectp1: 2300, ectp2: 900 }),
            settings: { powerCalculationMode: 'manual', includeCT2: true },
        });
        assert.equal(device.getCapabilityValue('measure_power'), 900);
    });

    it('gives the current of one phase, also when the car changes the number of phases', async () => {
        const phases = (l1: number, l2: number, l3: number) => status({
            ectp1: l1, ectt2: 'Internal Load', ectp2: l2, ectt3: 'Internal Load', ectp3: l3, phaseSetting: 'THREE_PHASE',
        });
        const { device } = await start({ status: phases(2300, 2300, 2300) });
        const current = () => device.getCapabilityValue('measure_current');
        assert.equal(current(), 10);
        // One phase, with a little left on the others.
        await fake.publish('zappi', phases(2300, 30, 0));
        assert.equal(current(), 10.13);
        await fake.publish('zappi', phases(2300, 2300, 0));
        assert.equal(current(), 10);
        await fake.publish('zappi', phases(0, 0, 0));
        assert.equal(current(), 0);
    });

    it('counts a clamp chosen in manual mode as a phase, whatever its type', async () => {
        const { device } = await start({
            status: status({ ectp1: 2300, ectp2: 2300, ectp4: 2300, ectt4: 'Grid' }),
            settings: { powerCalculationMode: 'manual', includeCT1: true, includeCT2: true, includeCT4: true },
        });
        assert.equal(device.getCapabilityValue('measure_power'), 6900);
        assert.equal(device.getCapabilityValue('measure_current'), 10);
    });

    it('shows negative power only when the setting allows it', async () => {
        const negative = status({ ectp1: -500 });
        const shown = await start({ status: negative });
        assert.equal(shown.device.getCapabilityValue('measure_power'), -500);
        fake = createHomey();
        const hidden = await start({ status: negative, settings: { showNegativeValues: false } });
        assert.equal(hidden.device.getCapabilityValue('measure_power'), 0);
    });

    it('adds the chosen CTs to the house power', async () => {
        const { device } = await start({
            status: status({ ectp1: 2000, ectp2: 700 }),
            settings: { includeHouseCT1: true, includeHouseCT2: true },
        });
        assert.equal(device.getCapabilityValue('measure_power_house'), 2700);
    });
});

describe('Zappi energy', () => {
    it('adds energy for the time between two statuses', async () => {
        const { device } = await start({ status: status({ ectp1: 3600 }) });
        assert.equal(device.getCapabilityValue('meter_power'), 0);
        clock.advance(60);
        await fake.publish('zappi', status({ ectp1: 3600 }));
        assert.equal(device.getCapabilityValue('meter_power'), 0.06);
    });

    it('adds nothing after a long break in the data', async () => {
        const { device } = await start({ status: status({ ectp1: 3600 }) });
        clock.advance(3600);
        await fake.publish('zappi', status({ ectp1: 3600 }));
        assert.equal(device.getCapabilityValue('meter_power'), 0);
    });

    it('ignores the status of another Zappi', async () => {
        const { device } = await start();
        await fake.publish('zappi', status({ sno: '999', ectp1: 7000 }));
        assert.equal(device.getCapabilityValue('measure_power'), 0);
    });

    it('adds the offset from the settings', async () => {
        const { device } = await start();
        await device.setCapabilityValue('meter_power', 10);
        await device.onSettings({
            oldSettings: device.getSettings(),
            newSettings: { ...device.getSettings(), totalEnergyOffset: 5 },
            changedKeys: ['totalEnergyOffset'],
        });
        assert.equal(device.getCapabilityValue('meter_power'), 15);
    });

    it('sums the history of today', async () => {
        const { device } = await start();
        fake.hub.answers.getDayHourHistory = () => [
            { h1d: 3600000, h1b: 1800000, h2d: 900000 },
            { h3b: 900000, imp: 7200000 },
        ];
        await fake.publish('zappi', status());
        assert.equal(device.getCapabilityValue('charge_energy_today'), 2);
    });
});

describe('Zappi energy meter', () => {
    it('never goes down for negative power', async () => {
        const { device } = await start({ status: status({ ectp1: -500 }) });
        await device.setCapabilityValue('meter_power', 10);
        clock.advance(60);
        await fake.publish('zappi', status({ ectp1: -500 }));
        assert.equal(device.getCapabilityValue('meter_power'), 10);
        assert.equal(device.getCapabilityValue('measure_power'), -500);
    });
});

describe('Zappi charge mode memory', () => {
    const lastCommand = () => fake.hub.callsTo('setZappiChargeMode').at(-1);

    it('keeps a new mode when the next status still has the old one', async () => {
        const { device } = await start();
        await device.setChargeMode(3);
        await fake.publish('zappi', status({ zmo: 2 }));
        assert.equal(device.getCapabilityValue('charge_mode'), '3');
        await device.setChargerState(true);
        assert.deepEqual(lastCommand(), [SERIAL, 3]);
    });

    it('does not turn on in Fast after a late status and a turn off', async () => {
        const { device } = await start({ status: status({ zmo: 1 }) });
        await device.setChargeMode(3);
        await fake.publish('zappi', status({ zmo: 1 }));
        await device.setChargerState(false);
        await device.setChargerState(true);
        assert.deepEqual(lastCommand(), [SERIAL, 3]);
    });

    it('follows the status again after a while', async () => {
        const { device } = await start();
        await device.setChargeMode(3);
        clock.advance(31);
        await fake.publish('zappi', status({ zmo: 2 }));
        assert.equal(device.getCapabilityValue('charge_mode'), '2');
    });

    it('turns on in the last mode also after a restart', async () => {
        const first = await start({ status: status({ zmo: 3 }) });
        const saved = first.device.getStoreValue('lastOnState');
        fake = createHomey();
        const { device } = await start({
            status: status({ zmo: 4 }),
            beforeInit: restarted => restarted.store.lastOnState = saved,
        });
        await device.setChargerState(true);
        assert.deepEqual(lastCommand(), [SERIAL, 3]);
    });
});

describe('Zappi green level and phase setting after a command', () => {
    it('keeps a new green level when the next status still has the old one', async () => {
        const { device } = await start({ status: status({ mgl: 50 }) });
        fake.hub.answers.setZappiGreenLevel = () => ({ mgl: 80 });
        await device.setMinimumGreenLevel(80);
        await fake.publish('zappi', status({ mgl: 50 }));
        assert.equal(device.getCapabilityValue('minimum_green_level'), 80);
        clock.advance(31);
        await fake.publish('zappi', status({ mgl: 50 }));
        assert.equal(device.getCapabilityValue('minimum_green_level'), 50);
    });

    it('keeps a new phase setting when the next status still has the old one', async () => {
        const { device } = await start({ status: status({ phaseSetting: '1' }) });
        const before = device.getCapabilityValue('zappi_phase_setting');
        fake.hub.answers.setZappiPhaseSetting = () => ({ status: 0 });
        await device.setPhaseSetting('THREE_PHASE' as any);
        await fake.publish('zappi', status({ phaseSetting: '1' }));
        assert.equal(device.getCapabilityValue('zappi_phase_setting'), 'THREE_PHASE');
        clock.advance(31);
        await fake.publish('zappi', status({ phaseSetting: '1' }));
        assert.equal(device.getCapabilityValue('zappi_phase_setting'), before);
    });
});

describe('Zappi boost after a command', () => {
    const shown = (device: Awaited<ReturnType<typeof start>>['device']) => [
        'zappi_boost_mode', 'zappi_boost_kwh', 'zappi_boost_kwh_remaining', 'zappi_boost_time',
    ].map(id => device.getCapabilityValue(id));

    it('keeps the new boost when the next status still has the old one', async () => {
        const { device } = await start({ status: status({ che: 2 }) });
        await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Smart), 10, '0700');
        const commanded = shown(device);
        await fake.publish('zappi', status({ che: 2 }));
        assert.deepEqual(shown(device), commanded);
        assert.deepEqual(commanded.slice(0, 3), [ZappiBoostModeText.Smart, 10, 10]);
    });

    it('follows the status again after a while', async () => {
        const { device } = await start();
        await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Manual), 10);
        clock.advance(31);
        await fake.publish('zappi', status());
        assert.deepEqual(shown(device).slice(0, 3), [ZappiBoostModeText.Stop, 0, 0]);
    });

    it('says that the Zappi has not confirmed a boost, until it does', async () => {
        const { device } = await start();
        await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Manual), 10);
        await fake.publish('zappi', status({ cmt: 3 }));
        assert.equal(device.boostUnconfirmed, false);
        clock.advance(31);
        // The status can still have the confirmation of the command before.
        await fake.publish('zappi', status({ cmt: 254 }));
        assert.equal(device.boostUnconfirmed, false);
        await fake.publish('zappi', status({ cmt: 7 }));
        assert.equal(device.boostUnconfirmed, true);
        await fake.publish('zappi', status({ cmt: 254, bsm: 1, tbk: 10 }));
        assert.equal(device.boostUnconfirmed, false);
        // The boost is over, and a later command has not been confirmed yet.
        await fake.publish('zappi', status({ cmt: 2 }));
        assert.equal(device.boostUnconfirmed, false);
    });

    it('forgets an unconfirmed boost after a stop, a new charge mode or a while', async () => {
        const { device } = await start();
        const unconfirmed = async () => {
            await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Manual), 10);
            clock.advance(31);
            await fake.publish('zappi', status({ cmt: 20 }));
            assert.equal(device.boostUnconfirmed, true);
        };
        await unconfirmed();
        await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Stop));
        clock.advance(31);
        await fake.publish('zappi', status({ cmt: 20 }));
        assert.equal(device.boostUnconfirmed, false);
        await unconfirmed();
        await device.setChargeMode(1);
        await fake.publish('zappi', status({ cmt: 20 }));
        assert.equal(device.boostUnconfirmed, false);
        await unconfirmed();
        clock.advance(10 * 60);
        assert.equal(device.boostUnconfirmed, false);
    });

    it('says nothing about a boost when the status has no command counter', async () => {
        const { device } = await start();
        await device.setBoostMode(device.getBoostMode(ZappiBoostModeText.Manual), 10);
        clock.advance(31);
        await fake.publish('zappi', status({ cmt: undefined }));
        assert.equal(device.boostUnconfirmed, false);
    });

    it('shows what remains of a boost when nothing is charged yet', async () => {
        const { device } = await start({ status: status({ bsm: 1, tbk: 10, che: undefined }) });
        assert.equal(device.getCapabilityValue('zappi_boost_kwh_remaining'), 10);
    });
});

describe('Zappi trigger cards', () => {
    it('does not trigger for the state at start', async () => {
        await start({ status: status({ pst: 'C2', sta: 3 }) });
        await fake.publish('zappi', status({ pst: 'C2', sta: 3 }));
        for (const id of ['charging_started', 'charger_status_changed', 'ev_connected', 'charge_mode_changed', 'boost_mode_changed'])
            assert.equal(triggered(id).length, 0, id);
    });

    it('triggers when charging starts and stops', async () => {
        await start();
        await fake.publish('zappi', status({ pst: 'C2', sta: 3 }));
        await fake.publish('zappi', status({ pst: 'C2', sta: 3 }));
        assert.equal(triggered('charging_started').length, 1);
        assert.equal(triggered('charging_stopped').length, 0);
        await fake.publish('zappi', status({ pst: 'C2', sta: 5 }));
        assert.equal(triggered('charging_stopped').length, 1);
        assert.deepEqual(triggered('charger_status_changed').map(t => t.tokens), [
            { charger_status: 'CHARGING' },
            { charger_status: 'CHARGE_COMPLETE' },
        ]);
    });

    it('triggers once when the charge is complete, with the charged energy', async () => {
        await start({ status: status({ pst: 'C2', sta: 3, ectp1: 7200 }) });
        clock.advance(60);
        await fake.publish('zappi', status({ pst: 'C2', sta: 5, che: 12.5 }));
        await fake.publish('zappi', status({ pst: 'C2', sta: 5, che: 12.5 }));
        assert.deepEqual(triggered('charging_complete').map(t => t.tokens), [{ charged_energy: 12.5, charging_time: 1, peak_power: 7200 }]);
    });

    it('counts the time spent charging and the highest power of the session', async () => {
        const charging = (power: number, che: number) => status({ pst: 'C2', sta: 3, ectp1: power, che });
        const { device } = await start();
        const read = async (data: object) => {
            clock.advance(60);
            await fake.publish('zappi', data);
        };
        await read(charging(3600, 1));
        await read(charging(7200, 2));
        // A pause is not time spent charging.
        await read(status({ pst: 'C2', sta: 1, che: 3 }));
        await read(status({ pst: 'C2', sta: 1, che: 3 }));
        await read(charging(1400, 3));
        await read(status({ pst: 'C2', sta: 5, che: 4 }));
        assert.deepEqual(triggered('charging_complete')[0].tokens, { charged_energy: 4, charging_time: 3, peak_power: 7200 });
        assert.deepEqual(device.getStoreValue('chargeSession'), { chargingMs: 180000, peakPower: 7200, energy: 4, reportedEnergy: 4 });

        await read(status({ pst: 'A' }));
        assert.deepEqual(device.getStoreValue('chargeSession'), { chargingMs: 0, peakPower: 0, energy: 0, reportedEnergy: 0 });
    });

    it('does not count the time when the car draws no power', async () => {
        await start();
        for (const data of [
            status({ pst: 'C2', sta: 4, ectp1: 7200, che: 1 }),
            status({ pst: 'C2', sta: 4, ectp1: 7200, che: 1.5 }),
            status({ pst: 'B2', sta: 4, che: 1.5 }),
            status({ pst: 'B2', sta: 4, che: 1.5 }),
            status({ pst: 'B2', sta: 5, che: 1.5 }),
        ]) {
            clock.advance(60);
            await fake.publish('zappi', data);
        }
        assert.equal(triggered('charging_complete')[0].tokens.charging_time, 2);
    });

    it('triggers again in the same session only when more was charged', async () => {
        await start({ status: status({ pst: 'C2', sta: 3, ectp1: 7200 }) });
        for (const [sta, che] of [[5, 1.5], [4, 1.5], [5, 1.5], [4, 2], [5, 2]]) {
            clock.advance(60);
            await fake.publish('zappi', status({ pst: 'B2', sta, che, ectp1: sta === 4 ? 7200 : 0 }));
        }
        assert.deepEqual(triggered('charging_complete').map(c => c.tokens.charged_energy), [1.5, 2]);
    });

    it('keeps the session over a restart of the app', async () => {
        await start({
            status: status({ pst: 'C2', sta: 3, che: 5 }),
            beforeInit: (device) => { device.store.chargeSession = { chargingMs: 600000, peakPower: 7200, energy: 5 }; },
        });
        await fake.publish('zappi', status({ pst: 'C2', sta: 5, che: 5 }));
        assert.deepEqual(triggered('charging_complete')[0].tokens, { charged_energy: 5, charging_time: 10, peak_power: 7200 });
    });

    it('does not report the energy the Zappi kept from the last charge', async () => {
        await start({ status: status({ pst: 'A', che: 28.08 }) });
        await fake.publish('zappi', status({ pst: 'B1', sta: 1, che: 28.08 }));
        clock.advance(60);
        await fake.publish('zappi', status({ pst: 'B2', sta: 5, che: 28.08 }));
        assert.equal(triggered('charging_complete').length, 0);
    });

    it('does not call a charge complete when nothing was charged', async () => {
        await start({ status: status({ pst: 'A' }) });
        await fake.publish('zappi', status({ pst: 'B1', sta: 1, che: 0 }));
        await fake.publish('zappi', status({ pst: 'B2', sta: 5, che: 0 }));
        assert.equal(triggered('charging_complete').length, 0);
    });

    it('does not call a charge complete when it already was, or when the car is unplugged', async () => {
        await start({ status: status({ pst: 'C2', sta: 5 }) });
        await fake.publish('zappi', status({ pst: 'C2', sta: 5 }));
        await fake.publish('zappi', status({ pst: 'A', sta: 5 }));
        assert.equal(triggered('charging_complete').length, 0);
    });

    it('triggers when the car is disconnected and connected', async () => {
        await start();
        await fake.publish('zappi', status({ pst: 'A' }));
        assert.equal(triggered('ev_disconnected').length, 1);
        await fake.publish('zappi', status({ pst: 'B1' }));
        assert.equal(triggered('ev_connected').length, 1);
    });

    it('triggers when the charger is locked and unlocked, but not for its state at start', async () => {
        await start({ status: status({ lck: 23 }) });
        await fake.publish('zappi', status({ lck: 23 }));
        assert.equal(triggered('charger_locked').length, 0);
        await fake.publish('zappi', status({ lck: 22 }));
        await fake.publish('zappi', status({ lck: 22 }));
        assert.equal(triggered('charger_unlocked').length, 1);
        await fake.publish('zappi', status({ lck: 23 }));
        assert.equal(triggered('charger_locked').length, 1);
    });

    it('triggers for a charge mode or boost changed outside Homey', async () => {
        await start();
        await fake.publish('zappi', status({ zmo: 3 }));
        assert.equal(triggered('charge_mode_changed').length, 1);
        await fake.publish('zappi', status({ zmo: 3, bsm: 1, tbk: 5 }));
        assert.equal(triggered('boost_mode_changed').length, 1);
    });
});

describe('Zappi condition cards', () => {
    it('give an error until the hub has answered', async () => {
        const { device } = await start({ status: undefined });
        const cards: [string, object][] = [
            ['is_charging', {}], ['ev_is_connected', {}], ['charger_is_locked', {}], ['charge_mode_is', { charge_mode: 'FAST' }],
        ];
        for (const [id, args] of cards)
            await assert.rejects(async () => fake.flow.getConditionCard(id).run({ device, ...args }), /No data from myenergi yet/, id);
        await fake.publish('zappi', status());
        assert.equal(await fake.flow.getConditionCard('ev_is_connected').run({ device }), true);
    });

    const check = async (id: string, args: object = {}) => {
        const { device } = await start(args);
        return (more: object = {}) => fake.flow.getConditionCard(id).run({ device, ...more });
    };

    it('is charging', async () => {
        const isCharging = await check('is_charging');
        assert.equal(await isCharging(), false);
        await fake.publish('zappi', status({ pst: 'C2', sta: 3 }));
        assert.equal(await isCharging(), true);
    });

    it('car is connected', async () => {
        const isConnected = await check('ev_is_connected');
        assert.equal(await isConnected(), true);
        await fake.publish('zappi', status({ pst: 'A' }));
        assert.equal(await isConnected(), false);
    });

    it('charger is locked, from bit 0 of the lock field', async () => {
        const isLocked = await check('charger_is_locked');
        await fake.publish('zappi', status({ lck: 6 }));
        assert.equal(await isLocked(), false);
        await fake.publish('zappi', status({ lck: 7 }));
        assert.equal(await isLocked(), true);
    });

    it('charge mode is', async () => {
        const modeIs = await check('charge_mode_is');
        assert.equal(await modeIs({ charge_mode: 'ECO' }), true);
        assert.equal(await modeIs({ charge_mode: 'FAST' }), false);
    });
});

describe('Zappi action cards', () => {
    async function action(id: string, args: object = {}) {
        const { device } = await start();
        await fake.flow.getActionCard(id).run({ device, ...args });
        await flush();
        return device;
    }

    it('stops charging, and starts again in the last mode', async () => {
        const device = await action('stop_charging');
        assert.deepEqual(fake.hub.callsTo('setZappiChargeMode'), [[SERIAL, 4]]);
        assert.equal(triggered('charge_mode_changed').length, 1);
        await fake.flow.getActionCard('start_charging').run({ device });
        assert.deepEqual(fake.hub.callsTo('setZappiChargeMode')[1], [SERIAL, 2]);
    });

    it('sets the charge mode from both cards', async () => {
        const device = await action('set_charge_mode', { charge_mode_txt: 'ECO_PLUS' });
        assert.equal(device.getCapabilityValue('charge_mode'), '3');
        await fake.flow.getActionCard('select_charge_mode').run({ device, charge_mode_selector: 'FAST' });
        assert.deepEqual(fake.hub.callsTo('setZappiChargeMode'), [[SERIAL, 3], [SERIAL, 1]]);
    });

    it('reports a command that myenergi refuses', async () => {
        const { device } = await start();
        fake.hub.answers.setZappiChargeMode = () => ({ status: -1 });
        await assert.rejects(fake.flow.getActionCard('stop_charging').run({ device }), /failed/);
        assert.equal(device.chargeMode, 2);
        const errors = fake.errorLog.anonymized([]);
        assert.equal(errors.length, 1);
        assert.equal(errors[0].source, 'zappi');
        assert.match(errors[0].message, /failed:\nError: \{"status":-1\}/);
    });

    it('gives up on a command without an answer', async () => {
        const { device } = await start();
        fake.hub.answers.setZappiChargeMode = () => new Promise(() => { });
        const real = global.setTimeout;
        global.setTimeout = ((callback: () => void) => real(callback, 0)) as any;
        try {
            await assert.rejects(fake.flow.getActionCard('stop_charging').run({ device }), /failed/);
        } finally {
            global.setTimeout = real;
        }
        assert.match(fake.errorLog.anonymized([])[0].message, /No answer within 30 seconds/);
    });

    it('leaves the name out of a failed rename', async () => {
        const { device } = await start();
        fake.hub.answers.setAppKey = () => [];
        await device.onRenamed('Anna Smith');
        const [logged] = fake.errorLog.anonymized([]);
        assert.equal(logged.message, 'Failed to rename ZappiDevice at myenergi');
    });

    it('keeps what a device logs as an error', async () => {
        const { device } = await start();
        device.logError('something', new Error('broke'));
        assert.equal(fake.errorLog.anonymized([])[0].message, 'something Error: broke');
        assert.equal(device.errors.length, 1);
    });

    it('sets a boost, with the time rounded to 15 minutes', async () => {
        await action('set_boost_mode', { boost_mode_txt: 'SMART', boost_mode_kwh: 8, boost_mode_complete_time: '06:20' });
        assert.deepEqual(fake.hub.callsTo('setZappiBoostMode')[0].slice(2), [8, '0615']);
        assert.equal(triggered('boost_mode_changed').length, 1);
    });

    it('sets the phase setting', async () => {
        const device = await action('set_phase_setting', { phase_setting: 'THREE_PHASE' });
        assert.equal(fake.hub.callsTo('setZappiPhaseSetting').length, 1);
        assert.equal(device.getCapabilityValue('zappi_phase_setting'), 'THREE_PHASE');
    });

    it('sets whether a Libbi may supply the Zappi', async () => {
        const { device } = await start();
        const urls: string[] = [];
        let answer = '{"status":0}';
        (fake.homey.app.clients[CLIENT_ID] as any)._digest = { get: async (url: URL) => { urls.push(url.pathname); return answer; } };
        const run = (battery_supply: string) => fake.flow.getActionCard('set_battery_supply').run({ device, battery_supply });
        await run('off');
        await run('on');
        assert.deepEqual(urls, [`/cgi-batt-discharge-Z${SERIAL}-false`, `/cgi-batt-discharge-Z${SERIAL}-true`]);
        answer = '{"status":-2}';
        await assert.rejects(run('off'), /failed/);
        answer = '<html>';
        await assert.rejects(run('off'), /failed/);
    });

    it('sets the minimum green level', async () => {
        const { device } = await start();
        await fake.flow.getActionCard('set_minimum_green_level').run({ device, minimum_green_level: 80 });
        assert.equal(device.getCapabilityValue('minimum_green_level'), 80);
    });

    it('unlocks the charger', async () => {
        const { device } = await start();
        fake.hub.answers.unlockZappi = () => ({ status: 0 });
        await fake.flow.getActionCard('unlock_charger').run({ device });
        assert.deepEqual(fake.hub.callsTo('unlockZappi'), [[SERIAL]]);
    });

    it('resets the energy meter', async () => {
        const { device } = await start();
        await device.setCapabilityValue('meter_power', 42);
        await fake.flow.getActionCard('reset_energy_meter_zappi').run({ device });
        assert.equal(device.getCapabilityValue('meter_power'), 0);
    });

    it('sets and removes a single charge for tomorrow', async () => {
        fake = createHomey({ account: true });
        const { device } = await start();
        const card = fake.flow.getActionCard('set_single_charge');
        const vehicles = await card.autocompleteListeners.vehicle('fake', { device });
        assert.deepEqual(vehicles.map((v: any) => v.name), ['Fake EV']);

        await card.run({ device, kwh: 12, vehicle: vehicles[0], day: 'tomorrow', from_time: '00:00', to_time: '06:00' });
        assert.deepEqual(fake.account.callsTo('setZappiSingleCharge'), [[`fake-${SERIAL}`, {
            name: 'Homey', vehicleId: 'fake-vehicle', kWh: 12, date: '16-06-2026', fromTime: '00:00', toTime: '06:00',
        }]]);

        await fake.flow.getActionCard('remove_single_charge').run({ device });
        assert.deepEqual(fake.account.callsTo('removeZappiSingleCharges'), [[`fake-${SERIAL}`, 'Homey']]);
    });

    it('asks for the account sign-in for a single charge', async () => {
        const { device } = await start();
        await assert.rejects(fake.flow.getActionCard('remove_single_charge').run({ device }), /account sign-in/);
    });
});
