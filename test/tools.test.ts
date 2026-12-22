import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
    calculateDirectionalEnergy, calculateEnergy, getTariffBands, isCommandSuccessful,
    isDataStale, resolveHubAccount, withTimeout,
} from '../tools';
import { useFakeClock } from './support/harness';

let clock: ReturnType<typeof useFakeClock>;
beforeEach(() => { clock = useFakeClock(); });
afterEach(() => clock.restore());

/** A time the given number of seconds before now. */
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

describe('calculateEnergy', () => {
    it('adds the average power over the time passed', () => {
        // 1000 W rising to 3000 W for one hour is 2 kWh.
        assert.equal(calculateEnergy(ago(3600), 1000, 3000, 10), 12);
    });

    it('adds nothing when no time has passed', () => {
        assert.equal(calculateEnergy(ago(0), 3000, 3000, 5), 5);
    });

    it('adds nothing when the gap is longer than allowed', () => {
        assert.equal(calculateEnergy(ago(301), 3600, 3600, 5, 300), 5);
        assert.equal(calculateEnergy(ago(300), 3600, 3600, 5, 300), 5.3);
    });
});

describe('calculateDirectionalEnergy', () => {
    it('counts positive power as imported', () => {
        assert.deepEqual(calculateDirectionalEnergy(ago(3600), 1000, 3000), { imported: 2, exported: 0 });
    });

    it('counts negative power as exported', () => {
        assert.deepEqual(calculateDirectionalEnergy(ago(3600), -1000, -3000), { imported: 0, exported: 2 });
    });

    it('splits the time where the power crosses zero', () => {
        // Import falls from 3000 W for 45 minutes, then export rises to 1000 W.
        assert.deepEqual(calculateDirectionalEnergy(ago(3600), 3000, -1000), { imported: 1.125, exported: 0.125 });
        assert.deepEqual(calculateDirectionalEnergy(ago(3600), -1000, 3000), { imported: 1.125, exported: 0.125 });
    });

    it('adds nothing when the gap is longer than allowed', () => {
        assert.deepEqual(calculateDirectionalEnergy(ago(600), 3000, -1000, 300), { imported: 0, exported: 0 });
    });
});

describe('getTariffBands', () => {
    it('covers the whole day with a period that crosses midnight', () => {
        assert.deepEqual(getTariffBands('23:00-05:00', 1, 3), [
            { fromMinutes: 0, toMinutes: 300, price: 1 },
            { fromMinutes: 300, toMinutes: 1380, price: 3 },
            { fromMinutes: 1380, toMinutes: 1440, price: 1 },
        ]);
    });

    it('joins periods that overlap', () => {
        assert.deepEqual(getTariffBands('01:00-03:00, 02:00-04:00', 1, 3), [
            { fromMinutes: 0, toMinutes: 60, price: 3 },
            { fromMinutes: 60, toMinutes: 240, price: 1 },
            { fromMinutes: 240, toMinutes: 1440, price: 3 },
        ]);
    });

    it('gives the normal price all day without periods', () => {
        assert.deepEqual(getTariffBands('', 1, 3), [{ fromMinutes: 0, toMinutes: 1440, price: 3 }]);
    });

    it('refuses times and periods it cannot read', () => {
        assert.throws(() => getTariffBands('25:00-05:00', 1, 3), /Invalid time/);
        assert.throws(() => getTariffBands('10:75-11:00', 1, 3), /Invalid time/);
        assert.throws(() => getTariffBands('23:00', 1, 3), /Invalid period/);
    });
});

describe('isDataStale', () => {
    it('compares the UTC time of the data with the age limit', () => {
        assert.equal(isDataStale('15-06-2026', '11:50:00'), false);
        assert.equal(isDataStale('15-06-2026', '11:44:00'), true);
    });

    it('does not call data stale without a timestamp', () => {
        assert.equal(isDataStale(undefined, '11:00'), false);
        assert.equal(isDataStale('nonsense', '11:00'), false);
    });
});

describe('isCommandSuccessful', () => {
    it('accepts status 0 as a number or text', () => {
        assert.equal(isCommandSuccessful({ status: 0 }), true);
        assert.equal(isCommandSuccessful({ status: '0' }), true);
    });

    it('refuses other answers', () => {
        for (const answer of [undefined, null, {}, { status: '' }, { status: -14 }])
            assert.equal(isCommandSuccessful(answer), false);
    });
});

describe('resolveHubAccount', () => {
    const signedIn = { email: 'signed@example.com', password: 'new' };

    it('prefers a different account of the hub', () => {
        assert.deepEqual(resolveHubAccount({ accountEmail: 'hub@example.com', accountPassword: 'own' }, signedIn),
            { email: 'hub@example.com', password: 'own' });
    });

    it('uses the signed-in password for a copy of the signed-in account', () => {
        assert.deepEqual(resolveHubAccount({ accountEmail: signedIn.email, accountPassword: 'old' }, signedIn), signedIn);
    });

    it('gives no account when there is none', () => {
        assert.equal(resolveHubAccount({}, null), null);
    });
});

describe('withTimeout', () => {
    it('passes on an answer in time', async () => {
        assert.equal(await withTimeout(Promise.resolve('ok'), 1000), 'ok');
    });

    it('rejects when there is no answer', async () => {
        await assert.rejects(withTimeout(new Promise(() => { }), 5), /No answer within/);
    });
});
