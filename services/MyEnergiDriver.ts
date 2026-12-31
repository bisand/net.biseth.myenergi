import { Driver } from 'homey';
import { MyEnergi } from 'myenergi-api';
import { AppKeyValues } from 'myenergi-api/dist/src/models/AppKeyValues';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import type { MyEnergiApp } from '../app';
import { DataCallbackFunction } from '../dataCallbackFunction';
import { Capability } from '../models/Capability';
import { DeviceType } from '../models/DeviceType';
import { PairDevice } from '../models/PairDevice';
import { withRequestTimeouts } from '../tools';

/** A device found on a hub. */
export interface FoundDevice {
  sno: string;
  myenergiClientId: string;
}

export interface PairSettings {
  [key: string]: string;
}

const STATUS_LOADERS: { [type in DeviceType]: (client: MyEnergi) => Promise<unknown> } = {
  zappi: client => client.getStatusZappiAll(),
  eddi: client => client.getStatusEddiAll(),
  libbi: client => client.getStatusLibbiAll(),
  harvi: client => client.getStatusHarviAll(),
};

/**
 * What the Zappi, Eddi, Libbi and Harvi drivers have in common.
 */
export abstract class MyEnergiDriver extends Driver {

  /** Log an error and keep it for the diagnostics report. */
  // The SDK's own error method is left as it is: replacing it stops the app.
  public logError = (...args: unknown[]): void => {
    this.error(...args);
    this.myenergiApp.errorLog?.add(this.deviceType, args);
  };

  protected abstract readonly deviceType: DeviceType;
  protected abstract readonly _capabilities: Capability[];
  private _dataUpdateCallbacks = new Set<DataCallbackFunction>();

  protected get kind(): string {
    return this.deviceType.charAt(0).toUpperCase() + this.deviceType.slice(1);
  }

  protected get myenergiApp(): MyEnergiApp {
    return this.homey.app as unknown as MyEnergiApp;
  }

  public get capabilities(): string[] {
    return [...this._capabilities].sort((x, y) => x.order - y.order).map(value => value.name);
  }

  /**
   * onInit is called when the driver is initialized.
   */
  public async onInit() {
    this.myenergiApp.registerDataUpdateCallback(data => this.relayData(data));
    this.registerFlowCards();
    this.log(`${this.kind}Driver has been initialized`);
  }

  protected abstract registerFlowCards(): void;

  public registerDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.add(callback);
  }

  public removeDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.delete(callback);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private relayData(data: any) {
    if (process.env.DEBUG === '1') this.log('Received data from app. Relaying to devices.');
    if (!data)
      return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data.forEach((entry: any) => {
      if (entry[this.deviceType]) {
        this._dataUpdateCallbacks.forEach(callback => {
          callback(entry[this.deviceType]);
        });
      }
    });
  }

  public async getDeviceAndSiteName(myenergiClient: MyEnergi, deviceId: string, siteName?: Promise<unknown>): Promise<{ siteNameResult: AppKeyValues; nameResult: KeyValue[]; }> {
    const [siteNameResult, nameResult] = await Promise.all([
      siteName ?? myenergiClient.getAppKeyFull('siteName'),
      myenergiClient.getAppKey(`${this.kind.charAt(0)}${deviceId}`),
    ]) as [AppKeyValues, KeyValue[]];
    return { siteNameResult, nameResult };
  }

  /** The devices of this type on all hubs, each serial number once. */
  private async findDevices(): Promise<FoundDevice[]> {
    const clients = this.myenergiApp.clients;
    const perHub = await Promise.all(Object.keys(clients).map(async key => {
      const devices = await STATUS_LOADERS[this.deviceType](withRequestTimeouts(clients[key])).catch(this.logError) as FoundDevice[] | undefined;
      return (devices ?? []).map(device => Object.assign(device, { myenergiClientId: key }));
    }));
    const found: FoundDevice[] = [];
    for (const device of perHub.flat()) {
      if (!found.some(other => other.sno === device.sno))
        found.push(device);
    }
    return found;
  }

  /** The devices to offer when pairing one device found on a hub. */
  protected toPairDevices(found: FoundDevice, name: string, settings: PairSettings): PairDevice[] {
    return [{
      name,
      data: { id: found.sno },
      icon: 'icon.svg', // relative to: /drivers/<driver_id>/assets/
      store: {
        myenergiClientId: found.myenergiClientId,
      },
      capabilities: this.capabilities,
      capabilitiesOptions: {
      },
      settings,
    } as PairDevice];
  }

  private async listPairDevices(): Promise<PairDevice[]> {
    const devices = await this.findDevices();
    // The site name is the same for all devices of a hub, so ask for it once.
    const siteNames = new Map<MyEnergi, Promise<unknown>>();
    const pairDevices = await Promise.all(devices.map(async found => {
      let name = `${this.kind} ${found.sno}`;
      let hubSerial = '';
      let siteName = '';
      let serial = `${this.kind.charAt(0)}${found.sno}`;
      try {
        const client = withRequestTimeouts(this.myenergiApp.clients[found.myenergiClientId]);
        let request = siteNames.get(this.myenergiApp.clients[found.myenergiClientId]);
        if (!request) {
          request = client.getAppKeyFull('siteName');
          siteNames.set(this.myenergiApp.clients[found.myenergiClientId], request);
        }
        const { siteNameResult, nameResult } = await this.getDeviceAndSiteName(client, found.sno, request);
        hubSerial = Object.keys(siteNameResult)[0];
        siteName = Object.values(siteNameResult)[0][0].val;
        // The answer is empty when no name is stored for the device.
        serial = nameResult?.[0]?.key ?? serial;
        name = nameResult?.[0]?.val ?? name;
      } catch (error) {
        this.logError(error);
      }
      this.log(`Found: ${name}`);
      return this.toPairDevices(found, name, { hubSerial, siteName, [`${this.deviceType}Serial`]: serial });
    }));
    return pairDevices.flat();
  }

  /**
   * onPairListDevices is called when a user is adding a device
   * and the 'list_devices' view is called.
   * This should return an array with the data of devices that are available for pairing.
   */
  public async onPairListDevices() {
    if (!this.myenergiApp.clients || Object.keys(this.myenergiApp.clients).length < 1)
      throw new Error('Can not find any myenergi hubs. Please add the hub credentials under myenergi app settings.');

    try {
      return await this.listPairDevices();
    } catch (error) {
      throw new Error(`An error occurred while trying to fetch devices. Please check your credentials in the app settings. (${error instanceof Error ? error.message : JSON.stringify(error)})`, { cause: error });
    }
  }
}
