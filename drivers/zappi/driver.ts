import { Driver, FlowCardTriggerDevice } from 'homey';
import { Device } from 'homey/lib/FlowCardTriggerDevice';
import { MyEnergi, ZappiChargeMode, ZappiStatus } from 'myenergi-api';
import { AppKeyValues } from 'myenergi-api/dist/src/models/AppKeyValues';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import { MyEnergiApp } from '../../app';
import { DataCallbackFunction } from '../../dataCallbackFunction';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';
import { PairDevice } from '../../models/PairDevice';
import { ZappiDevice } from './device';
import { ZappiData } from './ZappiData';
import { ZappiStatusText } from './ZappiStatusText';

export class ZappiDriver extends Driver {

  private _dataUpdateCallbacks = new Set<DataCallbackFunction>();
  private _chargingStarted!: FlowCardTriggerDevice;
  private _chargingStopped!: FlowCardTriggerDevice;
  private _chargeModeChanged!: FlowCardTriggerDevice;
  private _chargerStatusChanged!: FlowCardTriggerDevice;
  private _boostModeChanged!: FlowCardTriggerDevice;
  private _evConnected!: FlowCardTriggerDevice;
  private _evDisconnected!: FlowCardTriggerDevice;

  private _capabilities: Capability[] = [
    new Capability('onoff', CapabilityType.Control, 1),
    new Capability('charge_mode_selector', CapabilityType.Control, 22),
    new Capability('button.reset_meter', CapabilityType.Control, 3),
    new Capability('button.reload_capabilities', CapabilityType.Control, 4),
    new Capability('set_minimum_green_level', CapabilityType.Control, 5),
    new Capability('charge_mode', CapabilityType.Sensor, 6),
    new Capability('charge_mode_txt', CapabilityType.Sensor, 7),
    new Capability('charger_status', CapabilityType.Sensor, 8),
    new Capability('charger_status_txt', CapabilityType.Sensor, 9),
    new Capability('charge_session_consumption', CapabilityType.Sensor, 10),
    new Capability('meter_power', CapabilityType.Sensor, 11),
    new Capability('measure_power', CapabilityType.Sensor, 12),
    new Capability('measure_current', CapabilityType.Sensor, 13),
    new Capability('measure_voltage', CapabilityType.Sensor, 14),
    new Capability('measure_frequency', CapabilityType.Sensor, 15),
    new Capability('zappi_boost_mode', CapabilityType.Sensor, 16),
    new Capability('minimum_green_level', CapabilityType.Sensor, 17),
    new Capability('zappi_boost_kwh', CapabilityType.Sensor, 18),
    new Capability('zappi_boost_time', CapabilityType.Sensor, 19),
    new Capability('zappi_boost_kwh_remaining', CapabilityType.Sensor, 20),
    new Capability('ev_connected', CapabilityType.Sensor, 21),
    new Capability('charger_locked', CapabilityType.Sensor, 22),
    new Capability('zappi_phase_setting', CapabilityType.Control, 2),
    new Capability('measure_power_house', CapabilityType.Sensor, 23),
    new Capability('ct1_type', CapabilityType.Sensor, 24),
    new Capability('measure_power_ct1', CapabilityType.Sensor, 25),
    new Capability('ct2_type', CapabilityType.Sensor, 26),
    new Capability('measure_power_ct2', CapabilityType.Sensor, 27),
    new Capability('ct3_type', CapabilityType.Sensor, 28),
    new Capability('measure_power_ct3', CapabilityType.Sensor, 29),
    new Capability('ct4_type', CapabilityType.Sensor, 30),
    new Capability('measure_power_ct4', CapabilityType.Sensor, 31),
    new Capability('ct5_type', CapabilityType.Sensor, 32),
    new Capability('measure_power_ct5', CapabilityType.Sensor, 33),
    new Capability('ct6_type', CapabilityType.Sensor, 34),
    new Capability('measure_power_ct6', CapabilityType.Sensor, 35),
    new Capability('charge_energy_today', CapabilityType.Sensor, 36),
    new Capability('evcharger_charging', CapabilityType.Control, 37),
    new Capability('evcharger_charging_state', CapabilityType.Sensor, 38),
  ];

  public zappiDevices: ZappiData[] = [];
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
    this._chargingStarted = this.homey.flow.getDeviceTriggerCard('charging_started');
    this._chargingStopped = this.homey.flow.getDeviceTriggerCard('charging_stopped');
    this._chargeModeChanged = this.homey.flow.getDeviceTriggerCard('charge_mode_changed');
    this._chargerStatusChanged = this.homey.flow.getDeviceTriggerCard('charger_status_changed');
    this._boostModeChanged = this.homey.flow.getDeviceTriggerCard('boost_mode_changed');
    this._evConnected = this.homey.flow.getDeviceTriggerCard('ev_connected');
    this._evDisconnected = this.homey.flow.getDeviceTriggerCard('ev_disconnected');

    // Flow logic
    const chargingCondition = this.homey.flow.getConditionCard('is_charging');
    chargingCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: is_charging');
        return;
      }
      dev.log(`Is Charging: ${args} - ${state}`);
      const statusText = dev.getChargerStatusText(dev.chargerStatus, dev.deviceState);
      const charging = statusText === ZappiStatusText.Charging || statusText === ZappiStatusText.Boosting; // true or false
      return charging;
    });

    const evConnectedCondition = this.homey.flow.getConditionCard('ev_is_connected');
    evConnectedCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: ev_is_connected');
        return;
      }
      dev.log(`EV Is Connected: ${args} - ${state}`);
      return dev.chargerStatus !== ZappiStatus.EvDisconnected;
    });

    const chargerLockedCondition = this.homey.flow.getConditionCard('charger_is_locked');
    chargerLockedCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: charger_is_locked');
        return;
      }
      dev.log(`Charger Is Locked: ${args} - ${state}`);
      return dev.chargerLocked;
    });

    const unlockChargerAction = this.homey.flow.getActionCard('unlock_charger');
    unlockChargerAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: unlock_charger');
        return;
      }
      dev.log(`Unlock Charger: ${args} - ${state}`);
      await dev.unlockCharger();
    });

    const chargeModeCondition = this.homey.flow.getConditionCard('charge_mode_is');
    chargeModeCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: charge_mode_is');
        return;
      }
      dev.log(`Charge Mode Is: ${args.charge_mode} - ${state}`);
      return dev.chargeMode === dev.getChargeMode(args.charge_mode);
    });

    const resetEnergyMeterAction = this.homey.flow.getActionCard('reset_energy_meter_zappi');
    resetEnergyMeterAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: reset_energy_meter_zappi');
        return;
      }
      dev.log('Resetting energy meter from flow');
      await dev.setCapabilityValue('meter_power', 0);
    });

    const startChargingAction = this.homey.flow.getActionCard('start_charging');
    startChargingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: start_charging');
        return;
      }
      dev.log(`Start Charging: ${args} - ${state}`);
      try {
        await dev.setChargerState(true);
      } catch (error) {
        dev.error(error);
      }
    });

    const stopChargingAction = this.homey.flow.getActionCard('stop_charging');
    stopChargingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: stop_charging');
        return;
      }
      dev.log(`Stop Charging: ${args} - ${state}`);
      try {
        await dev.setChargerState(false);
      } catch (error) {
        dev.error(error);
      }
    });

    const setChargeModeAction = this.homey.flow.getActionCard('set_charge_mode');
    setChargeModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: set_charge_mode');
        return;
      }
      dev.log(`Charge Mode: ${args.charge_mode_txt}`);
      dev.log(`State: ${state}`);
      try {
        dev.chargeMode = dev.getChargeMode(args.charge_mode_txt);
        if (dev.chargeMode !== ZappiChargeMode.Off) {
          dev.lastOnState = dev.chargeMode;
        }
        await dev.setChargeMode(dev.chargeMode);
      } catch (error) {
        dev.error(error);
      }
    });

    const selectChargeModeAction = this.homey.flow.getActionCard('select_charge_mode');
    selectChargeModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: select_charge_mode');
        return;
      }
      dev.log(`Charge Mode: ${args.charge_mode_selector}`);
      dev.log(`State: ${state}`);
      try {
        dev.chargeMode = dev.getChargeMode(args.charge_mode_selector);
        if (dev.chargeMode !== ZappiChargeMode.Off) {
          dev.lastOnState = dev.chargeMode;
        }
        await dev.setChargeMode(dev.chargeMode);
      } catch (error) {
        dev.error(error);
      }
    });

    const setBoostModeAction = this.homey.flow.getActionCard('set_boost_mode');
    setBoostModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: set_boost_mode');
        return;
      }
      dev.log(`Boost Mode: ${args.boost_mode_txt}, Boost Mode: ${args.boost_mode_kwh}, Boost Mode: ${args.boost_mode_complete_time}`);
      const kwh = args.boost_mode_kwh ? args.boost_mode_kwh as number : 0;
      const completeTime = dev.getValidBoostTime(args.boost_mode_complete_time ? args.boost_mode_complete_time : '0000');
      dev.log(`Complete time: ${completeTime}`);
      dev.log(`State: ${state}`);
      try {
        dev.boostMode = dev.getBoostMode(args.boost_mode_txt);
        dev.lastBoostState = dev.boostMode;
        await dev.setBoostMode(dev.boostMode, kwh, completeTime);
      } catch (error) {
        dev.error(error);
      }
    });

    const setPhaseSettingAction = this.homey.flow.getActionCard('set_phase_setting');
    setPhaseSettingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: set_phase_setting');
        return;
      }
      dev.log(`Phase Setting: ${args.phase_setting}`);
      dev.log(`State: ${state}`);
      await dev.setPhaseSetting(args.phase_setting);
    });

    const setMinimumGreenLevelAction = this.homey.flow.getActionCard('set_minimum_green_level');
    setMinimumGreenLevelAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: set_minimum_green_level');
        return;
      }
      dev.log(`Minimum Green Level: ${args.minimum_green_level}`);
      dev.log(`State: ${state}`);
      dev.minimumGreenLevel = args.minimum_green_level;
      try {
        await dev.setMinimumGreenLevel(dev.minimumGreenLevel);
      } catch (error) {
        dev.error(error);
      }
    });

    const setSingleChargeAction = this.homey.flow.getActionCard('set_single_charge');
    setSingleChargeAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: set_single_charge');
        return;
      }
      dev.log(`Single charge: ${args.kwh} kWh ${args.day} between ${args.from_time} and ${args.to_time}`);
      await dev.setSingleCharge(args.kwh, args.vehicle?.id, args.day, args.from_time, args.to_time);
    });
    setSingleChargeAction.registerArgumentAutocompleteListener('vehicle', async (query, args) => {
      const dev: ZappiDevice = args.device;
      const vehicles = await dev.getVehicles();
      return vehicles
        .map(vehicle => ({
          id: vehicle.id,
          name: `${vehicle.manufacturer} ${vehicle.model}`.trim(),
          description: `${vehicle.batterySize} kWh, ${vehicle.chargeRate} kW`,
        }))
        .filter(vehicle => vehicle.name.toLowerCase().includes(query.toLowerCase()));
    });

    const removeSingleChargeAction = this.homey.flow.getActionCard('remove_single_charge');
    removeSingleChargeAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.error('Unable to detect device on flow: remove_single_charge');
        return;
      }
      await dev.removeSingleCharge();
    });

    this.log('ZappiDriver has been initialized');
  }

  public triggerChargingStartedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargingStarted
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargingStartedFlow: ${x}`))
      .catch(this.error);
  }

  public triggerChargingStoppedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargingStopped
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargingStoppedFlow: ${x}`))
      .catch(this.error);
  }

  public triggerChargeModeFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargeModeChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargeModeFlow: ${x}`))
      .catch(this.error);
  }

  public triggerChargerStatusFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargerStatusChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargerStatusFlow: ${x}`))
      .catch(this.error);
  }

  public triggerBoostModeFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._boostModeChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerBoostModeFlow: ${x}`))
      .catch(this.error);
  }

  public triggerEvConnectedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._evConnected
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerEvConnectedFlow: ${x}`))
      .catch(this.error);
  }

  public triggerEvDisconnectedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._evDisconnected
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerEvDisconnectedFlow: ${x}`))
      .catch(this.error);
  }

  public registerDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.add(callback);
  }

  public removeDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.delete(callback);
  }

  public async getDeviceAndSiteName(myenergiClient: MyEnergi, deviceId: string): Promise<{ siteNameResult: AppKeyValues; zappiNameResult: KeyValue[]; }> {
    const [siteNameResult, zappiNameResult] = await Promise.all([
      myenergiClient.getAppKeyFull("siteName"),
      myenergiClient.getAppKey(`Z${deviceId}`),
    ]).catch(this.error) as [AppKeyValues, KeyValue[]];
    return { siteNameResult, zappiNameResult };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private dataUpdated(data: any[]) {
    if (process.env.DEBUG === '1') this.log('Received data from app. Relaying to devices.');
    if (data) {
      data.forEach((d) => {
        if (d.zappi) {
          this._dataUpdateCallbacks.forEach(callback => {
            callback(d.zappi);
          });
        }
      });
    }
  }

  private async loadZappiDevices(): Promise<ZappiData[]> {
    try {
      for (const key in (this.homey.app as MyEnergiApp).clients) {
        if (Object.prototype.hasOwnProperty.call((this.homey.app as MyEnergiApp).clients, key)) {
          const client: MyEnergi = (this.homey.app as MyEnergiApp).clients[key];
          const zappis: ZappiData[] = await client.getStatusZappiAll().catch(this.error) as ZappiData[];
          for (const zappi of zappis) {
            if (this.zappiDevices.findIndex((z: ZappiData) => z.sno === zappi.sno) === -1) {
              zappi.myenergiClientId = key;
              this.zappiDevices.push(zappi);
            }
          }
        }
      }
      return this.zappiDevices;
    } catch (error) {
      this.error(error);
    }
    return [];
  }

  private async getZappiDevices(): Promise<PairDevice[]> {
    const zappiDevices = await this.loadZappiDevices().catch(this.error) as ZappiData[];
    const myenergiClientId: string[] = [];
    const result = await Promise.all(zappiDevices.map(async (v: ZappiData): Promise<PairDevice> => {
      let deviceName = `Zappi ${v.sno}`;
      let hubSerial = "";
      let siteName = "";
      let zappiSerial = `Z${v.sno}`;
      try {
        const client = (this.homey.app as MyEnergiApp).clients[v.myenergiClientId as string];
        const { siteNameResult, zappiNameResult } = await this.getDeviceAndSiteName(client, v.sno);
        hubSerial = Object.keys(siteNameResult)[0];
        siteName = Object.values(siteNameResult)[0][0].val;
        zappiSerial = zappiNameResult ? zappiNameResult[0]?.key : v.sno;
        deviceName = zappiNameResult ? zappiNameResult[0].val : deviceName;
        if (v.myenergiClientId)
          myenergiClientId.push(v.myenergiClientId);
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
          zappiSerial: zappiSerial,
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
      throw new Error("Can not find any myenergi hubs. Please add the hub credentials under myenergi app settings.");

    try {
      const devs = await this.getZappiDevices();
      return devs ? devs : [];
    } catch (error) {
      throw new Error(`An error occurred while trying to fetch devices. Please check your credentials in the app settings. (${JSON.stringify(error)})`, { cause: error });
    }
  }
}

module.exports = ZappiDriver;
