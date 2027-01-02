import { FlowCardTriggerDevice } from 'homey';
import { MyEnergiDriver } from '../../services/MyEnergiDriver';
import { Device } from 'homey/lib/FlowCardTriggerDevice';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';
import type { EddiDevice } from './device';

export class EddiDriver extends MyEnergiDriver {

  protected readonly deviceType = 'eddi';
  private _temperatureChanged!: FlowCardTriggerDevice;
  private _heatingStarted!: FlowCardTriggerDevice;
  private _heatingStopped!: FlowCardTriggerDevice;
  private _maxTemperatureReached!: FlowCardTriggerDevice;
  protected readonly _capabilities: Capability[] = [
    new Capability('onoff', CapabilityType.Control, 1),
    new Capability('heater_status', CapabilityType.Sensor, 2),
    new Capability('meter_power', CapabilityType.Sensor, 3),
    new Capability('meter_power.imported', CapabilityType.Sensor, 3.1),
    new Capability('meter_power.exported', CapabilityType.Sensor, 3.2),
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

  /**
   * onInit is called when the driver is initialized.
   */
  protected registerFlowCards(): void {
    const resetEnergyMeterAction = this.homey.flow.getActionCard('reset_energy_meter_eddi');
    resetEnergyMeterAction.registerRunListener(async (args) => {
      const dev = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: reset_energy_meter_eddi');
        return;
      }
      dev.log('Resetting energy meter from flow');
      await dev.resetTotalMeters();
    });

    const startBoostAction = this.homey.flow.getActionCard('start_eddi_boost');
    startBoostAction.registerRunListener(async (args) => {
      const dev: EddiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: start_eddi_boost');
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
        this.logError('Unable to detect device on flow: stop_eddi_boost');
        return;
      }
      dev.log(`Stopping boost on heater ${args.heater} from flow`);
      await dev.stopBoost(args.heater);
    });

    this._heatingStarted = this.homey.flow.getDeviceTriggerCard('eddi_heating_started');
    this._heatingStopped = this.homey.flow.getDeviceTriggerCard('eddi_heating_stopped');
    this._maxTemperatureReached = this.homey.flow.getDeviceTriggerCard('eddi_max_temperature_reached');

    const heatingCondition = this.homey.flow.getConditionCard('eddi_is_heating');
    heatingCondition.registerRunListener(async (args) => {
      const dev: EddiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: eddi_is_heating');
        return;
      }
      dev.requireStatus();
      return dev.isHeating;
    });

    this._temperatureChanged = this.homey.flow.getDeviceTriggerCard('eddi_temperature_changed');
    // The card fires once per probe, so only run the flow whose selected
    // probe matches the one that reported a new temperature.
    this._temperatureChanged.registerRunListener((args, state) => args.probe === state.probe);
  }

  public triggerHeatingFlow(device: Device, heating: boolean): void {
    (heating ? this._heatingStarted : this._heatingStopped)
      .trigger(device, {}, {})
      .catch(this.logError);
  }

  public triggerMaxTemperatureFlow(device: Device): void {
    this._maxTemperatureReached
      .trigger(device, {}, {})
      .catch(this.logError);
  }

  public triggerTemperatureChangedFlow(device: Device, tokens?: object | undefined, state?: object | undefined) {
    this._temperatureChanged
      .trigger(device, tokens, state)
      .then((x: unknown) => this.log(`triggerTemperatureChangedFlow: ${x}`))
      .catch(this.logError);
  }

   
}

module.exports = EddiDriver;
