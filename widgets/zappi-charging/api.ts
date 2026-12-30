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
                done: Math.max(0, target - remaining),
                target,
                until: boost === 'SMART' ? value('zappi_boost_time') : null,
            }
            : null,
    };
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
        const kwh = Number(body.kwh);
        const charged = Number(device.getCapabilityValue('charge_session_consumption')) || 0;
        if (!Number.isFinite(kwh) || kwh <= 0)
            throw new Error('Boost energy must be a positive number.');
        // Zappi counts session energy towards a manual boost target, so a
        // target at or below what is already charged does nothing.
        if (kwh <= charged)
            throw new Error('Manual boost must exceed what the session has already charged.');
        await device.setBoostMode(ZappiBoostMode.Manual, kwh, '0000');
        return status(device);
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async stopBoost({ homey, body }: { homey: any; body: { zappiId: string } }) {
        const device = findZappi(homey, body.zappiId);
        if (device.chargeMode === ZappiChargeMode.Off || `${device.getCapabilityValue('charge_mode')}` === `${ZappiChargeMode.Off}`)
            throw new Error('Stopping a boost has no effect while the charge mode is Off.');
        await device.setBoostMode(ZappiBoostMode.Stop);
        return status(device);
    },
};
