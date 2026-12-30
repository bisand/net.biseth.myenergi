import { FoundDevice, MyEnergiDriver, PairSettings } from '../../services/MyEnergiDriver';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';
import { PairDevice } from '../../models/PairDevice';
import { LibbiDevice } from './device';
import { Device, FlowCardTriggerDevice } from 'homey';

export class LibbiDriver extends MyEnergiDriver {

  protected readonly deviceType = 'libbi';
  private _statusChanged!: FlowCardTriggerDevice;

  protected readonly _capabilities: Capability[] = [
    new Capability('libbi_mode_selector', CapabilityType.Control, 1),
    new Capability('button.reset_meter', CapabilityType.Control, 2),
    new Capability('button.reload_capabilities', CapabilityType.Control, 3),
    new Capability('measure_battery', CapabilityType.Sensor, 4),
    new Capability('battery_charging_state', CapabilityType.Sensor, 5),
    new Capability('measure_power', CapabilityType.Sensor, 6),
    new Capability('libbi_status', CapabilityType.Sensor, 7),
    new Capability('measure_power_generated', CapabilityType.Sensor, 8),
    new Capability('measure_voltage', CapabilityType.Sensor, 9),
    new Capability('measure_frequency', CapabilityType.Sensor, 10),
    new Capability('charge_session_consumption', CapabilityType.Sensor, 11),
    new Capability('meter_power.charged', CapabilityType.Sensor, 12),
    new Capability('meter_power.discharged', CapabilityType.Sensor, 13),
  ];

  /**
   * The solar generation of the Libbi's built-in hybrid inverter is exposed
   * as a second pairable device, since Homey Energy does not allow one
   * device to be both a home battery and a solar producer.
   */
  private readonly _solarCapabilities: Capability[] = [
    new Capability('button.reset_meter', CapabilityType.Control, 1),
    new Capability('button.reload_capabilities', CapabilityType.Control, 2),
    new Capability('measure_power', CapabilityType.Sensor, 3),
    new Capability('meter_power', CapabilityType.Sensor, 4),
  ];

  /**
   * Capabilities that use the myenergi account API. Only added to devices
   * whose hub has an account email and password in the app settings.
   */
  public readonly accountCapabilities: string[] = ['libbi_charge_from_grid', 'libbi_charge_target'];

  public get solarCapabilities(): string[] {
    return this._solarCapabilities.sort((x, y) => x.order - y.order).map(value => value.name);
  }

  /**
   * onInit is called when the driver is initialized.
   */
  protected registerFlowCards(): void {
    this._statusChanged = this.homey.flow.getDeviceTriggerCard('libbi_status_changed');

    const modeCondition = this.homey.flow.getConditionCard('libbi_mode_is');
    modeCondition.registerRunListener(async (args) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: libbi_mode_is');
        return;
      }
      dev.requireStatus();
      return dev.mode === args.libbi_mode;
    });

    const setLibbiModeAction = this.homey.flow.getActionCard('set_libbi_mode');
    setLibbiModeAction.registerRunListener(async (args, state) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_libbi_mode');
        return;
      }
      dev.log(`Libbi Mode: ${args.libbi_mode}`);
      dev.log(`State: ${state}`);
      await dev.setMode(args.libbi_mode, true);
    });

    const setChargeFromGridAction = this.homey.flow.getActionCard('set_libbi_charge_from_grid');
    setChargeFromGridAction.registerRunListener(async (args) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_libbi_charge_from_grid');
        return;
      }
      dev.log(`Libbi charge from grid: ${args.charge_from_grid}`);
      await dev.setChargeFromGrid(args.charge_from_grid === 'on');
    });

    const setChargeTargetAction = this.homey.flow.getActionCard('set_libbi_charge_target');
    setChargeTargetAction.registerRunListener(async (args) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_libbi_charge_target');
        return;
      }
      dev.log(`Libbi charge target: ${args.charge_target}`);
      await dev.setChargeTarget(args.charge_target);
    });

    const setTariffAction = this.homey.flow.getActionCard('set_libbi_cheap_tariff_periods');
    setTariffAction.registerRunListener(async (args) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: set_libbi_cheap_tariff_periods');
        return;
      }
      await dev.setCheapTariffPeriods(args.periods, args.cheap_price, args.normal_price);
    });

    const chargeFromGridCondition =this.homey.flow.getConditionCard('libbi_charge_from_grid_enabled');
    chargeFromGridCondition.registerRunListener(async (args) => {
      const dev: LibbiDevice = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: libbi_charge_from_grid_enabled');
        return;
      }
      return dev.isChargeFromGridEnabled();
    });
  }

   
   
  public triggerStatusFlow(device: Device, status: string): void {
    this._statusChanged
      .trigger(device, { libbi_status: status }, {})
      .catch(this.logError);
  }

  /** The battery and the solar generation of a Libbi are paired as two devices. */
  protected toPairDevices(found: FoundDevice, name: string, settings: PairSettings): PairDevice[] {
    const [battery] = super.toPairDevices(found, name, settings);
    if (this.myenergiApp.accountClients[found.myenergiClientId])
      battery.capabilities = [...this.capabilities, ...this.accountCapabilities];
    const solar = {
      ...battery,
      name: `${name} Solar`,
      data: { id: found.sno, type: 'solar' },
      capabilities: this.solarCapabilities,
      capabilitiesOptions: {
        'measure_power': {
          'title': {
            'en': 'Solar power',
            'no': 'Soleffekt',
            'nl': 'Zonnevermogen',
            'sv': 'Soleffekt',
            'de': 'Solarleistung',
          },
        },
        'meter_power': {
          'title': {
            'en': 'Solar energy',
            'no': 'Solenergi',
            'nl': 'Zonne-energie',
            'sv': 'Solenergi',
            'de': 'Solarenergie',
          },
        },
      },
    } as PairDevice;
    return [battery, solar];
  }
}

module.exports = LibbiDriver;
