import type { Device } from 'homey';

export interface CapabilitySyncOptions {
  /**
   * Capabilities whose order among themselves matters, since Homey derives the
   * default picker from the capability order.
   */
  ordered?: string[];
  /** Capabilities that are added and removed somewhere else. */
  ignored?: string[];
  /** Shown on the device while its capabilities change. */
  message: string;
}

/**
 * Work out the fewest capabilities to remove and add. Removing a capability
 * breaks the flows that use it, so one that should stay is left alone, unless
 * it has to move to get the ordered capabilities in the right order.
 * @param current Capabilities of the device
 * @param wanted Capabilities the device should have, in order
 */
export function planCapabilityChanges(current: string[], wanted: string[], ordered: string[] = [], ignored: string[] = []): { remove: string[]; add: string[] } {
  const has = current.filter(cap => !ignored.includes(cap));
  const want = wanted.filter(cap => !ignored.includes(cap));

  const remove = has.filter(cap => !want.includes(cap));
  const add = want.filter(cap => !has.includes(cap));

  // A new capability is added last. From the first ordered capability that
  // ends up in the wrong place, move it and the ones that follow it.
  const result = [...has.filter(cap => want.includes(cap)), ...add].filter(cap => ordered.includes(cap));
  const target = want.filter(cap => ordered.includes(cap));
  const firstWrong = target.findIndex((cap, i) => result[i] !== cap);
  if (firstWrong >= 0) {
    for (const cap of target.slice(firstWrong)) {
      if (has.includes(cap))
        remove.push(cap);
      if (!add.includes(cap))
        add.push(cap);
    }
    add.sort((a, b) => want.indexOf(a) - want.indexOf(b));
  }

  return { remove, add };
}

/**
 * Bring the capabilities of a device up to date. Capabilities that stay keep
 * their values, flows and history.
 */
export async function syncCapabilities(device: Device & { logError: (...args: unknown[]) => void }, wanted: string[], options: CapabilitySyncOptions): Promise<void> {
  const { remove, add } = planCapabilityChanges(device.getCapabilities(), wanted, options.ordered, options.ignored);
  if (!remove.length && !add.length)
    return;

  await device.setUnavailable(options.message).catch(device.logError);
  const values: { [capability: string]: unknown } = {};
  for (const cap of remove) {
    try {
      values[cap] = device.getCapabilityValue(cap);
      await device.removeCapability(cap);
      device.log(`*** ${cap} - Removed`);
    } catch (error) {
      device.logError(error);
    }
  }
  for (const cap of add) {
    try {
      if (device.hasCapability(cap))
        continue;
      await device.addCapability(cap);
      if (values[cap] !== undefined && values[cap] !== null)
        await device.setCapabilityValue(cap, values[cap]);
      device.log(`*** ${cap} - Added`);
    } catch (error) {
      device.logError(error);
    }
  }
  await device.setAvailable().catch(device.logError);
}
