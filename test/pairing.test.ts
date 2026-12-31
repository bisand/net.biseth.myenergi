/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CLIENT_ID, createDriver, createHomey } from './support/harness';

const list = async (driverId: string, options = {}) => {
    const fake = createHomey(options);
    const driver = await createDriver(fake, driverId) as any;
    return { fake, driver, pair: () => driver.onPairListDevices() };
};

describe('pairing', () => {
    it('offers the devices of a hub with their names from myenergi', async () => {
        const { driver, pair } = await list('zappi');
        const [device] = await pair();
        assert.equal(device.name, 'Fake Z99999999');
        assert.deepEqual(device.data, { id: 99999999 });
        assert.deepEqual(device.store, { myenergiClientId: CLIENT_ID });
        assert.deepEqual(device.settings, { hubSerial: 'H00000000', siteName: 'Fake siteName', zappiSerial: 'Z99999999' });
        assert.deepEqual(device.capabilities, driver.capabilities);
    });

    it('names a device by its serial number when myenergi has no name', async () => {
        const { fake, pair } = await list('eddi');
        fake.hub.answers.getAppKey = () => null;
        assert.equal((await pair())[0].name, 'Eddi 99999997');
    });

    it('keeps the serial number when the list of names is empty', async () => {
        const { fake, pair } = await list('zappi');
        fake.hub.answers.getAppKey = () => [];
        const [device] = await pair();
        assert.equal(device.name, 'Zappi 99999999');
        assert.equal(device.settings.zappiSerial, 'Z99999999');
    });

    it('says why the devices could not be listed', async () => {
        const { driver, pair } = await list('zappi');
        driver.listPairDevices = () => Promise.reject(new Error('Connection lost'));
        await assert.rejects(pair(), /Connection lost/);
    });

    it('offers a device once, also when two hubs report it', async () => {
        const { fake, pair } = await list('harvi');
        (fake.homey.app.clients as any).second = fake.hub.client;
        assert.equal((await pair()).length, 1);
    });

    it('offers a Libbi as a battery and a solar device', async () => {
        const [battery, solar] = await (await list('libbi')).pair();
        assert.equal(solar.name, `${battery.name} Solar`);
        assert.equal(solar.data.type, 'solar');
        assert.ok(!battery.capabilities.includes('libbi_charge_from_grid'));
    });

    it('adds the account capabilities to a Libbi with an account', async () => {
        const [battery] = await (await list('libbi', { account: true })).pair();
        assert.ok(battery.capabilities.includes('libbi_charge_from_grid'));
    });

    it('asks for credentials when no hub is added', async () => {
        const { fake, pair } = await list('zappi');
        delete (fake.homey.app.clients as any)[CLIENT_ID];
        await assert.rejects(pair(), /add the hub credentials/);
    });
});
