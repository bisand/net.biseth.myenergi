import { Driver, FlowCardTriggerDevice } from 'homey';
import { Device } from 'homey/lib/FlowCardTriggerDevice';
import { MyEnergi } from 'myenergi-api';
import { AppKeyValues } from 'myenergi-api/dist/src/models/AppKeyValues';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import { MyEnergiApp } from '../../app';
import { DataCallbackFunction } from '../../dataCallbackFunction';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';
import { PairDevice } from '../../models/PairDevice';
import type { EddiDevice } from './device';
import { EddiData } from './EddiData';

export class EddiDriver extends Driver {

  private _dataUpdateCallbacks = new Set<DataCallbackFunction>();
  private _temperatureChanged!: FlowCardTriggerDevice;
  private _capabilities: Capability[] = [
    new Capability('onoff', CapabilityType.Control, 1),
    new Capability('heater_status', CapabilityType.Sensor, 2),
    new Capability('meter_power', CapabilityType.Sensor, 3),
    new Capability('ct1_type', CapabilityType.Sensor, 4),
    new Capability('meter_power_ct1', CapabilityType.Sensor, 5),
    new Capability('measure_power_ct1', CapabilityType.Sensor, 6),
    new Capability('measure_current_ct1', CapabilityType.Sensor, 7),
    new Capability('ct2_type', CapabilityType.Sensor, 8),
    new Capability('meter_power_ct2', CapabilityType.Sensor, 9),
    new Capability('measure_power_ct2', CapabilityType.Sensor, 10),
    new Capability('measure_current_ct2', CapabilityType.Sensor, 11),
    new Capability('ct3_type', CapabilityType.Sensor, 12),
    new Capability('meter_power_ct3', CapabilityType.Sensor, 13),
    new Capability('measure_power_ct3', CapabilityType.Sensor, 14),
    new Capability('measure_current_ct3', CapabilityType.Sensor, 15),
    new Capability('measure_power_generated', CapabilityType.Sensor, 16),
    new Capability('meter_power_generated', CapabilityType.Sensor, 17),
    new Capability('heater_1_name', CapabilityType.Sensor, 18),
    new Capability('heater_2_name', CapabilityType.Sensor, 19),
    new Capability('measure_power', CapabilityType.Sensor, 20),
    new Capability('measure_power_diverted', CapabilityType.Sensor, 21),
    new Capability('meter_power_diverted', CapabilityType.Sensor, 22),
    new Capability('measure_voltage', CapabilityType.Sensor, 23),
    new Capability('measure_frequency', CapabilityType.Sensor, 24),
    new Capability('button.reset_meter', CapabilityType.Control, 25),
    new Capability('button.reset_meter_ct1', CapabilityType.Control, 26),
    new Capability('button.reset_meter_ct2', CapabilityType.Control, 27),
    new Capability('button.reset_meter_ct3', CapabilityType.Control, 28),
    new Capability('button.reset_meter_generated', CapabilityType.Control, 29),
    new Capability('button.reset_meter_diverted', CapabilityType.Control, 30),
    new Capability('button.reload_capabilities', CapabilityType.Control, 31),
    new Capability('measure_temperature.tp1', CapabilityType.Sensor, 32),
    new Capability('measure_temperature.tp2', CapabilityType.Sensor, 33),
  ];

  public get capabilities(): string[] {
    return this._capabilities.sort((x, y) => x.order - y.order).map(value => value.name);
  }

  public get capabilityObjects(): Capability[] {
    return this._capabilities.sort((x, y) => x.order - y.order);
  }


  /**
   * onInit is called when the driver is initialized.
   */
  public async onInit() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.homey.app as MyEnergiApp).registerDataUpdateCallback((data: any) => this.dataUpdated(data));

    const resetEnergyMeterAction = this.homey.flow.getActionCard('reset_energy_meter_eddi');
    resetEnergyMeterAction.registerRunListener(async (args) => {
      const dev = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: reset_energy_meter_eddi');
        return;
      }
      dev.log('Resetting energy meter from flow');
      await dev.setCapabilityValue('meter_power', 0);
    });

    const startBoostAction = this.homey.flow.getActionCard('start_eddi_boost');
    startBoostAction.registerRunListener(async (args) => {
      const dev: EddiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: start_eddi_boost');
        return;
      }
      // The card's duration is given in milliseconds and is optional.
      const minutes = args.duration ? Math.max(1, Math.round(args.duration / 60000)) : 60;
      dev.log(`Starting boost on heater ${args.heater} for ${minutes} minutes from flow`);
      await dev.startBoost(args.heater, minutes);
    });

    const stopBoostAction = this.homey.flow.getActionCard('stop_eddi_boost');
    stopBoostAction.registerRunListener(async (args) => {
      const dev: EddiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: stop_eddi_boost');
        return;
      }
      dev.log(`Stopping boost on heater ${args.heater} from flow`);
      await dev.stopBoost(args.heater);
    });

    this._temperatureChanged = this.homey.flow.getDeviceTriggerCard('eddi_temperature_changed');
    // The card fires once per probe, so only run the flow whose selected
    // probe matches the one that reported a new temperature.
    this._temperatureChanged.registerRunListener((args, state) => args.probe === state.probe);

    this.log('EddiDriver has been initialized');
  }

  public triggerTemperatureChangedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._temperatureChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerTemperatureChangedFlow: ${x}`))
      .catch(this.error);
  }

  public registerDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.add(callback);
  }

  public removeDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.delete(callback);
  }

  public async getDeviceAndSiteName(myenergiClient: MyEnergi, deviceId: string): Promise<{ siteNameResult: AppKeyValues; eddiNameResult: KeyValue[]; }> {
    const [siteNameResult, eddiNameResult] = await Promise.all([
      myenergiClient.getAppKeyFull('siteName'),
      myenergiClient.getAppKey(`E${deviceId}`),
    ]).catch(this.error) as [AppKeyValues, KeyValue[]];
    return { siteNameResult, eddiNameResult };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private dataUpdated(data: any[]) {
    if (process.env.DEBUG === '1') this.log('Received data from app. Relaying to devices.');
    if (data) {
      data.forEach(d => {
        if (d.eddi) {
          this._dataUpdateCallbacks.forEach(callback => {
            callback(d.eddi);
          });
        }
      });
    }
  }

  private async loadEddiDevices(): Promise<EddiData[]> {
    // Built anew for every pairing, since hubs and devices can change in between.
    const found: EddiData[] = [];
    try {
      for (const key in (this.homey.app as MyEnergiApp).clients) {
        if (Object.prototype.hasOwnProperty.call((this.homey.app as MyEnergiApp).clients, key)) {
          const client: MyEnergi = (this.homey.app as MyEnergiApp).clients[key];
          const eddis: EddiData[] = await client.getStatusEddiAll().catch(this.error) as EddiData[];
          for (const eddi of eddis) {
            if (found.findIndex((e: EddiData) => e.sno === eddi.sno) === -1) {
              eddi.myenergiClientId = key;
              found.push(eddi);
            }
          }
        }
      }
      return found;
    } catch (error) {
      this.error(error);
    }
    return [];
  }

  private async getEddiDevices(): Promise<PairDevice[]> {
    const eddiDevices = await this.loadEddiDevices().catch(this.error) as EddiData[];
    const result = await Promise.all(eddiDevices.map(async (v: EddiData): Promise<PairDevice> => {
      let deviceName = `Eddi ${v.sno}`;
      let hubSerial = '';
      let siteName = '';
      let eddiSerial = `E${v.sno}`;
      try {
        const client = (this.homey.app as MyEnergiApp).clients[v.myenergiClientId as string];
        const { siteNameResult, eddiNameResult: eddiNameResult } = await this.getDeviceAndSiteName(client, v.sno);
        hubSerial = Object.keys(siteNameResult)[0];
        siteName = Object.values(siteNameResult)[0][0].val;
        eddiSerial = eddiNameResult ? eddiNameResult[0]?.key : v.sno;
        deviceName = eddiNameResult ? eddiNameResult[0].val : deviceName;
      } catch (error) {
        this.error(error);
      }
      return {
        name: deviceName,
        data: { id: v.sno },
        icon: 'icon.svg', // relative to: /drivers/<driver_id>/assets/
        store: {
          myenergiClientId: v.myenergiClientId,
        },
        capabilities: this.capabilities,
        capabilitiesOptions: {
        },
        settings: {
          hubSerial: hubSerial,
          siteName: siteName,
          eddiSerial: eddiSerial,
        },
      } as PairDevice;
    })).catch(this.error) as PairDevice[];
    return result;
  }

  /**
   * onPairListDevices is called when a user is adding a device
   * and the 'list_devices' view is called.
   * This should return an array with the data of devices that are available for pairing.
   */
  public async onPairListDevices() {
    if (!(this.homey.app as MyEnergiApp).clients || Object.keys((this.homey.app as MyEnergiApp).clients).length < 1)
      throw new Error('Can not find any myenergi hubs. Please add the hub credentials under myenergi app settings.');

    try {
      const devs = await this.getEddiDevices();
      return devs ? devs : [];
    } catch (error) {
      throw new Error(`An error occurred while trying to fetch devices. Please check your credentials in the app settings. (${JSON.stringify(error)})`, { cause: error });
    }
  }

}

module.exports = EddiDriver;
