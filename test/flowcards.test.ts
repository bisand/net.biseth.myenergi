import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { declaredCards, driverIds } from './support/homey';
import { createDriver, createHomey } from './support/harness';

/**
 * Catches a card that is added to a compose file without any code, or renamed
 * in only one of the two places.
 */
describe('every declared flow card is wired up', () => {
    for (const driverId of driverIds()) {
        it(driverId, async () => {
            const fake = createHomey();
            await createDriver(fake, driverId);
            for (const type of ['conditions', 'actions'] as const) {
                for (const id of declaredCards(driverId, type))
                    assert.ok(fake.flow.cards.get(`${type}/${id}`)?.runListener, `${type}/${id} has no run listener`);
            }
            for (const id of declaredCards(driverId, 'triggers'))
                assert.ok(fake.flow.cards.has(`triggers/${id}`), `triggers/${id} is never used`);
        });
    }
});
