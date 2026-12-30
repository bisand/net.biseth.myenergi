import { FlowCardTriggerDevice } from 'homey';
import { MyEnergiDriver } from '../../services/MyEnergiDriver';
import { Device } from 'homey/lib/FlowCardTriggerDevice';
import { ZappiStatus } from 'myenergi-api';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';
import { ZappiDevice } from './device';
import { ZappiStatusText } from './ZappiStatusText';

export class ZappiDriver extends MyEnergiDriver {

  protected readonly deviceType = 'zappi';
  private _chargingStarted!: FlowCardTriggerDevice;
  private _chargingStopped!: FlowCardTriggerDevice;
  private _chargingComplete!: FlowCardTriggerDevice;
  private _chargeModeChanged!: FlowCardTriggerDevice;
  private _chargerStatusChanged!: FlowCardTriggerDevice;
  private _boostModeChanged!: FlowCardTriggerDevice;
  private _evConnected!: FlowCardTriggerDevice;
  private _evDisconnected!: FlowCardTriggerDevice;
  private _chargerLocked!: FlowCardTriggerDevice;
  private _chargerUnlocked!: FlowCardTriggerDevice;

  protected readonly _capabilities: Capability[] = [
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

  /**
   * onInit is called when the driver is initialized.
   */
  protected registerFlowCards(): void {
    this._chargingStarted = this.homey.flow.getDeviceTriggerCard('charging_started');
    this._chargingStopped = this.homey.flow.getDeviceTriggerCard('charging_stopped');
    this._chargingComplete = this.homey.flow.getDeviceTriggerCard('charging_complete');
    this._chargeModeChanged = this.homey.flow.getDeviceTriggerCard('charge_mode_changed');
    this._chargerStatusChanged = this.homey.flow.getDeviceTriggerCard('charger_status_changed');
    this._boostModeChanged = this.homey.flow.getDeviceTriggerCard('boost_mode_changed');
    this._evConnected = this.homey.flow.getDeviceTriggerCard('ev_connected');
    this._evDisconnected = this.homey.flow.getDeviceTriggerCard('ev_disconnected');
    this._chargerLocked = this.homey.flow.getDeviceTriggerCard('charger_locked');
    this._chargerUnlocked = this.homey.flow.getDeviceTriggerCard('charger_unlocked');
    this.registerWidgetSettings();

    // Flow logic
    const chargingCondition = this.homey.flow.getConditionCard('is_charging');
    chargingCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: is_charging');
        return;
      }
      dev.requireStatus();
      dev.log(`Is Charging: ${args} - ${state}`);
      const statusText = dev.getChargerStatusText(dev.chargerStatus, dev.deviceState);
      const charging = statusText === ZappiStatusText.Charging || statusText === ZappiStatusText.Boosting; // true or false
      return charging;
    });

    const evConnectedCondition = this.homey.flow.getConditionCard('ev_is_connected');
    evConnectedCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: ev_is_connected');
        return;
      }
      dev.requireStatus();
      dev.log(`EV Is Connected: ${args} - ${state}`);
      return dev.chargerStatus !== ZappiStatus.EvDisconnected;
    });

    const chargerLockedCondition = this.homey.flow.getConditionCard('charger_is_locked');
    chargerLockedCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: charger_is_locked');
        return;
      }
      dev.requireStatus();
      dev.log(`Charger Is Locked: ${args} - ${state}`);
      return dev.chargerLocked;
    });

    const unlockChargerAction = this.homey.flow.getActionCard('unlock_charger');
    unlockChargerAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: unlock_charger');
        return;
      }
      dev.log(`Unlock Charger: ${args} - ${state}`);
      await dev.unlockCharger();
    });

    const chargeModeCondition = this.homey.flow.getConditionCard('charge_mode_is');
    chargeModeCondition.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: charge_mode_is');
        return;
      }
      dev.requireStatus();
      dev.log(`Charge Mode Is: ${args.charge_mode} - ${state}`);
      return dev.chargeMode === dev.getChargeMode(args.charge_mode);
    });

    const resetEnergyMeterAction = this.homey.flow.getActionCard('reset_energy_meter_zappi');
    resetEnergyMeterAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: reset_energy_meter_zappi');
        return;
      }
      dev.log('Resetting energy meter from flow');
      await dev.resetEnergyMeter();
    });

    const startChargingAction = this.homey.flow.getActionCard('start_charging');
    startChargingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: start_charging');
        return;
      }
      dev.log(`Start Charging: ${args} - ${state}`);
      await dev.setChargerState(true);
    });

    const stopChargingAction = this.homey.flow.getActionCard('stop_charging');
    stopChargingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: stop_charging');
        return;
      }
      dev.log(`Stop Charging: ${args} - ${state}`);
      await dev.setChargerState(false);
    });

    const setChargeModeAction = this.homey.flow.getActionCard('set_charge_mode');
    setChargeModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_charge_mode');
        return;
      }
      dev.log(`Charge Mode: ${args.charge_mode_txt}`);
      dev.log(`State: ${state}`);
      await dev.setChargeMode(dev.getChargeMode(args.charge_mode_txt));
    });

    const selectChargeModeAction = this.homey.flow.getActionCard('select_charge_mode');
    selectChargeModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: select_charge_mode');
        return;
      }
      dev.log(`Charge Mode: ${args.charge_mode_selector}`);
      dev.log(`State: ${state}`);
      await dev.setChargeMode(dev.getChargeMode(args.charge_mode_selector));
    });

    const setBoostModeAction = this.homey.flow.getActionCard('set_boost_mode');
    setBoostModeAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_boost_mode');
        return;
      }
      dev.log(`Boost Mode: ${args.boost_mode_txt}, Boost Mode: ${args.boost_mode_kwh}, Boost Mode: ${args.boost_mode_complete_time}`);
      const kwh = args.boost_mode_kwh ? args.boost_mode_kwh as number : 0;
      const completeTime = dev.getValidBoostTime(args.boost_mode_complete_time ? args.boost_mode_complete_time : '0000');
      dev.log(`Complete time: ${completeTime}`);
      dev.log(`State: ${state}`);
      await dev.setBoostMode(dev.getBoostMode(args.boost_mode_txt), kwh, completeTime);
    });

    const setPhaseSettingAction = this.homey.flow.getActionCard('set_phase_setting');
    setPhaseSettingAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_phase_setting');
        return;
      }
      dev.log(`Phase Setting: ${args.phase_setting}`);
      dev.log(`State: ${state}`);
      await dev.setPhaseSetting(args.phase_setting);
    });

    const setBatterySupplyAction = this.homey.flow.getActionCard('set_battery_supply');
    setBatterySupplyAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_battery_supply');
        return;
      }
      await dev.setBatterySupply(args.battery_supply === 'on');
    });

    const setMinimumGreenLevelAction = this.homey.flow.getActionCard('set_minimum_green_level');
    setMinimumGreenLevelAction.registerRunListener(async (args, state) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_minimum_green_level');
        return;
      }
      dev.log(`Minimum Green Level: ${args.minimum_green_level}`);
      dev.log(`State: ${state}`);
      await dev.setMinimumGreenLevel(args.minimum_green_level);
    });

    const setSingleChargeAction = this.homey.flow.getActionCard('set_single_charge');
    setSingleChargeAction.registerRunListener(async (args) => {
      const dev: ZappiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_single_charge');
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
        this.logError('Unable to detect device on flow: remove_single_charge');
        return;
      }
      await dev.removeSingleCharge();
    });
  }

  /**
   * Trigger the flows for a charger that was locked or unlocked.
   */
  public triggerChargerLockFlow(device: Device, locked: boolean): void {
    (locked ? this._chargerLocked : this._chargerUnlocked)
      .trigger(device, {}, {})
      .catch(this.logError);
  }

  /** Let the user choose which Zappi a charging widget shows. */
  private registerWidgetSettings(): void {
    this.homey.dashboards.getWidget('zappi-charging').registerSettingAutocompleteListener('zappi', async query =>
      this.getDevices()
        .map(device => ({ id: `${device.getData().id}`, name: device.getName() }))
        .filter(zappi => zappi.name.toLowerCase().includes(query.toLowerCase())));
  }

  public triggerChargingStartedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargingStarted
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargingStartedFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerChargingStoppedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargingStopped
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargingStoppedFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerChargingCompleteFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargingComplete
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargingCompleteFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerChargeModeFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargeModeChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargeModeFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerChargerStatusFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._chargerStatusChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerChargerStatusFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerBoostModeFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._boostModeChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerBoostModeFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerEvConnectedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._evConnected
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerEvConnectedFlow: ${x}`))
      .catch(this.logError);
  }

  public triggerEvDisconnectedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._evDisconnected
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerEvDisconnectedFlow: ${x}`))
      .catch(this.logError);
  }

   
}

module.exports = ZappiDriver;
