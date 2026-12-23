import type { ZappiDevice } from '../../drivers/zappi/device';
import type { ZappiChargeModeText } from '../../drivers/zappi/ZappiChargeModeText';

/**
 * The Zappi the widget is set up with. A widget knows its device by Homey's
 * own device id, which the SDK gives no documented way to look up.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findZappi(homey: any, deviceId: string): ZappiDevice {
    const devices: ZappiDevice[] = homey.drivers.getDriver('zappi').getDevices();
    const match = devices.find(device => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ids = device as any;
        return [ids.getId?.(), ids.__id].includes(deviceId);
    });
    // With a single Zappi there is nothing to mix up. With several, never
    // control one that might be the wrong one.
    const device = match ?? (devices.length === 1 ? devices[0] : undefined);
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
    async getStatus({ homey, query }: { homey: any; query: { deviceId: string } }) {
        return status(findZappi(homey, query.deviceId));
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async setMode({ homey, body }: { homey: any; body: { deviceId: string; mode: ZappiChargeModeText } }) {
        const device = findZappi(homey, body.deviceId);
        // Throws on an unknown mode.
        await device.setChargeMode(device.getChargeMode(body.mode));
        return status(device);
    },
};
