import { MyEnergiDriver } from '../../services/MyEnergiDriver';
import { Capability } from '../../models/Capability';
import { CapabilityType } from '../../models/CapabilityType';

export class HarviDriver extends MyEnergiDriver {

  protected readonly deviceType = 'harvi';
  protected readonly _capabilities: Capability[] = [
    new Capability('meter_power', CapabilityType.Sensor, 1),
    new Capability('meter_power.imported', CapabilityType.Sensor, 2),
    new Capability('meter_power.exported', CapabilityType.Sensor, 3),
    new Capability('measure_power', CapabilityType.Sensor, 4),
    new Capability('ct1_type', CapabilityType.Sensor, 5),
    new Capability('measure_power_ct1', CapabilityType.Sensor, 6),
    new Capability('ct2_type', CapabilityType.Sensor, 7),
    new Capability('measure_power_ct2', CapabilityType.Sensor, 8),
    new Capability('ct3_type', CapabilityType.Sensor, 9),
    new Capability('measure_power_ct3', CapabilityType.Sensor, 10),
    new Capability('button.reset_meter', CapabilityType.Control, 11),
    new Capability('button.reload_capabilities', CapabilityType.Control, 12),
  ];

  /**
   * onInit is called when the driver is initialized.
   */
  protected registerFlowCards(): void {
    const resetEnergyMeterAction = this.homey.flow.getActionCard('reset_energy_meter_harvi');
    resetEnergyMeterAction.registerRunListener(async (args) => {
      const dev = args.device;
      if (!dev) {
        this.logError('Unable to detect device on flow: reset_energy_meter_harvi');
        return;
      }
      dev.log('Resetting energy meter from flow');
      await dev.resetEnergyMeters();
    });
  }

   
   
}

module.exports = HarviDriver;
