import { Device } from 'homey';
import { MyEnergi } from 'myenergi-api';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import type { MyEnergiApp } from '../app';
import { DataCallbackFunction } from '../dataCallbackFunction';
import { DeviceType } from '../models/DeviceType';
import type { MyEnergiDriver } from './MyEnergiDriver';
import { CapabilitySyncOptions, syncCapabilities } from './syncCapabilities';
import { withRequestTimeouts } from '../tools';

/**
 * What the Zappi, Eddi, Libbi and Harvi devices have in common.
 */
export abstract class MyEnergiDevice extends Device {

  protected abstract readonly deviceType: DeviceType;
  private _dataCallback?: DataCallbackFunction;
  private _deleted = false;

  public deviceId!: string;
  public myenergiClientId!: string;

  /** Log an error and keep it for the diagnostics report. */
  // The SDK's own error method is left as it is: replacing it stops the app.
  public logError = (...args: unknown[]): void => {
    this.error(...args);
    (this.homey.app as unknown as MyEnergiApp).errorLog?.add(this.deviceType, args);
  };

  /** The device type as a name, like "Zappi". */
  protected get kind(): string {
    return this.deviceType.charAt(0).toUpperCase() + this.deviceType.slice(1);
  }

  /**
   * The myenergi API client of this device's hub. Looked up on every use, since
   * the app replaces its clients when the hub credentials change.
   */
  public get myenergiClient(): MyEnergi | undefined {
    const client = (this.homey.app as unknown as MyEnergiApp).clients[this.myenergiClientId];
    return client && withRequestTimeouts(client);
  }

  /** The longest gap between two readings that energy is calculated over. */
  protected get maxEnergyGapSeconds(): number {
    return (this.homey.app as unknown as MyEnergiApp).getMaxEnergyGapSeconds(this.myenergiClientId);
  }

  protected identify(): void {
    this.deviceId = this.getData().id;
    this.myenergiClientId = this.getStoreValue('myenergiClientId');
  }

  /** Called with the status of all devices of this type on a hub. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected abstract dataUpdated(data: any[]): void | Promise<void>;

  protected startDataUpdates(): void {
    // The device can be deleted while onInit waits for the hub.
    if (this._deleted)
      return;
    (this.homey.app as unknown as MyEnergiApp).checkHubOfDevice(this).catch(this.logError);
    this._dataCallback = data => this.dataUpdated(data);
    (this.driver as MyEnergiDriver).registerDataUpdateCallback(this._dataCallback);
  }

  /**
   * The current status of this device, for use at start. Devices that start
   * together share one request to the hub.
   */
  protected async readStatus<T>(): Promise<T | undefined> {
    // The hub may have been renamed since the device was added.
    await (this.homey.app as unknown as MyEnergiApp).checkHubOfDevice(this);
    // The app keys its shared requests on its own client, not the limited one.
    const client = (this.homey.app as unknown as MyEnergiApp).clients[this.myenergiClientId];
    if (!client)
      return undefined;
    const data = await (this.homey.app as unknown as MyEnergiApp).getRecentStatus(client);
    const devices = data.flatMap(entry => (entry as { [type: string]: { sno: unknown }[] | undefined })[this.deviceType] ?? []);
    // The serial number can be a number in one place and a string in another.
    const status = devices.find(device => `${device.sno}` === `${this.deviceId}`);
    return status ? { ...status } as unknown as T : undefined;
  }

  /** Set a capability value, unless it already has that value. */
  protected updateCapability(capability: string, value: unknown): Promise<void> {
    if (this.getCapabilityValue(capability) === value)
      return Promise.resolve();
    return this.setCapabilityValue(capability, value);
  }

  /** The capabilities this device should have, in order. */
  protected driverCapabilities(): string[] {
    return (this.driver as MyEnergiDriver).capabilities;
  }

  protected capabilitySyncOptions(): Pick<CapabilitySyncOptions, 'ordered' | 'ignored'> {
    return {};
  }

  protected async updateCapabilities(): Promise<void> {
    await syncCapabilities(this, this.driverCapabilities(), {
      ...this.capabilitySyncOptions(),
      message: `${this.kind} is updating its capabilities and will be back shortly.`,
    }).catch(this.logError);
  }

  /**
   * Remove and add back all capabilities. Only run when the user asks for it,
   * since it breaks the flows that use them.
   */
  protected async reloadCapabilities(): Promise<void> {
    await this.setUnavailable(`${this.kind} is currently doing some maintenance tasks and will be back shortly.`).catch(this.logError);
    this.log(`****** Initializing ${this.kind} sensor capabilities ******`);
    const values: { [name: string]: unknown } = {};
    // Remove all capabilities in case the order has changed
    for (const cap of this.getCapabilities()) {
      try {
        values[cap] = this.getCapabilityValue(cap);
        await this.removeCapability(cap).catch(this.logError);
        this.log(`*** ${cap} - Removed`);
      } catch (error) {
        this.logError(error);
      }
    }
    // Re-apply all capabilities.
    for (const cap of this.driverCapabilities()) {
      try {
        if (this.hasCapability(cap))
          continue;
        await this.addCapability(cap).catch(this.logError);
        if (values[cap] !== undefined && values[cap] !== null)
          this.setCapabilityValue(cap, values[cap]).catch(this.logError);
        this.log(`*** ${cap} - Added`);
      } catch (error) {
        this.logError(error);
      }
    }
    this.log(`****** Sensor capability initialization complete ******`);
    this.setAvailable().catch(this.logError);
  }

  /** Fill in the site and serial number settings, when they are missing. */
  protected async fillSiteSettings(): Promise<void> {
    const serialKey = `${this.deviceType}Serial`;
    const settings = this.getSettings();
    if (!settings || (settings.siteName && settings.hubSerial && settings[serialKey]))
      return;
    try {
      const { siteNameResult, nameResult } = await (this.driver as MyEnergiDriver).getDeviceAndSiteName(this.myenergiClient as MyEnergi, this.deviceId);
      await this.setSettings({
        siteName: Object.values(siteNameResult)[0][0].val,
        hubSerial: Object.keys(siteNameResult)[0],
        [serialKey]: nameResult?.[0]?.key ?? `${this.kind.charAt(0)}${this.deviceId}`,
      }).catch(this.logError);
    } catch (error) {
      this.logError(error);
    }
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  public async onRenamed(name: string): Promise<void> {
    const result = await this.myenergiClient?.setAppKey(`${this.kind.charAt(0)}${this.deviceId}`, name).catch(this.logError) as KeyValue[];
    if (result && result.length && result[0].val === name)
      this.log(`${this.kind}Device was renamed to ${name}`);
    else
      // Without the name: a later rename would leave it in the diagnostics report.
      this.logError(`Failed to rename ${this.kind}Device at myenergi`);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  public async onDeleted(): Promise<void> {
    this._deleted = true;
    if (this._dataCallback)
      (this.driver as MyEnergiDriver).removeDataUpdateCallback(this._dataCallback);
    this.log(`${this.kind}Device has been deleted`);
  }
}
