import { ZappiBoostMode, ZappiChargeMode } from 'myenergi-api';
import type { ZappiDevice } from '../../drivers/zappi/device';
import type { ZappiChargeModeText } from '../../drivers/zappi/ZappiChargeModeText';

/**
 * The Zappi chosen in the widget settings, known by the id in its device data.
 * Never another one, so a deleted Zappi gives an error.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findZappi(homey: any, zappiId: string): ZappiDevice {
    const devices: ZappiDevice[] = homey.drivers.getDriver('zappi').getDevices();
    const device = devices.find(candidate => `${candidate.getData().id}` === zappiId);
    if (!device)
        throw new Error('The Zappi of this widget was not found.');
    return device;
}

// The Zappi keeps the energy of the last session after the car is unplugged.
function isCarUnplugged(device: ZappiDevice): boolean {
    return device.getCapabilityValue('charger_status_txt') === 'EV_DISCONNECTED';
}

/** What the widget shows, from the values the device already has. */
function status(device: ZappiDevice) {
    const value = (name: string) => device.getCapabilityValue(name);
    const boost = value('zappi_boost_mode');
    const target = Number(value('zappi_boost_kwh')) || 0;
    const remaining = Math.max(0, Number(value('zappi_boost_kwh_remaining')) || 0);
    return {
        name: device.getName(),
        available: device.getAvailable(),
        status: value('charger_status_txt'),
        mode: value('charge_mode'),
        power: Number(value('measure_power')) || 0,
        energy: Number(value('charge_session_consumption')) || 0,
        boost: (boost === 'MANUAL' || boost === 'SMART') && target > 0
            ? {
                done: isCarUnplugged(device) ? 0 : Math.max(0, target - remaining),
                target,
                until: boost === 'SMART' ? value('zappi_boost_time') : null,
            }
            : null,
        boostUnconfirmed: device.boostUnconfirmed,
    };
}

const MIN_BOOST_KWH = 1;
const MAX_BOOST_KWH = 100;

function isChargeMode(device: ZappiDevice, mode: ZappiChargeMode): boolean {
    return device.chargeMode === mode || `${device.getCapabilityValue('charge_mode')}` === `${mode}`;
}

module.exports = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async getStatus({ homey, query }: { homey: any; query: { zappiId: string } }) {
        return status(findZappi(homey, query.zappiId));
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async setMode({ homey, body }: { homey: any; body: { zappiId: string; mode: ZappiChargeModeText } }) {
        const device = findZappi(homey, body.zappiId);
        // Throws on an unknown mode.
        await device.setChargeMode(device.getChargeMode(body.mode));
        return status(device);
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async startBoost({ homey, body }: { homey: any; body: { zappiId: string; kwh: number } }) {
        const device = findZappi(homey, body.zappiId);
        if (isChargeMode(device, ZappiChargeMode.Fast))
            throw new Error('Manual boost is not available while the charge mode is Fast.');
        if (isChargeMode(device, ZappiChargeMode.Off))
            throw new Error('Manual boost is not available while the charge mode is Off.');
        const raw: unknown = body.kwh;
        const kwh = typeof raw === 'number'
            ? raw
            : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
        if (!Number.isInteger(kwh) || kwh < MIN_BOOST_KWH || kwh > MAX_BOOST_KWH)
            throw new Error(`Boost energy must be a whole number from ${MIN_BOOST_KWH} to ${MAX_BOOST_KWH} kWh.`);
        // The widget asks for extra energy, but the Zappi counts what the session
        // has already charged towards a manual boost target.
        const charged = isCarUnplugged(device) ? 0 : Number(device.getCapabilityValue('charge_session_consumption')) || 0;
        await device.setBoostMode(ZappiBoostMode.Manual, Math.ceil(charged + kwh), '0000');
        return status(device);
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async stopBoost({ homey, body }: { homey: any; body: { zappiId: string } }) {
        const device = findZappi(homey, body.zappiId);
        if (isChargeMode(device, ZappiChargeMode.Off))
            throw new Error('Stopping a boost has no effect while the charge mode is Off.');
        await device.setBoostMode(ZappiBoostMode.Stop);
        return status(device);
    },
};
