import { MyEnergiDevice } from '../../services/MyEnergiDevice';
import { Harvi } from 'myenergi-api';
import { HarviSettings } from '../../models/HarviSettings';
import { calculateDirectionalEnergy, calculateEnergy, isDataStale } from '../../tools';
import { HarviData } from "./HarviData";

/**
 * Key-order independent comparison of two energy objects.
 */
function stableStringify(obj?: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(obj ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

class HarviDevice extends MyEnergiDevice {

  protected readonly deviceType = 'harvi';
  private _ectp1 = 0;
  private _ectp2 = 0;
  private _ectp3 = 0;
  private _dataIsStale = false;
  private _ectt1 = '';
  private _ectt2 = '';
  private _ectt3 = '';
  private _power = 0;

  private _lastPowerMeasurement = 0;
  private _lastEnergyCalculation: Date = new Date();
  private _settings!: HarviSettings;
  private _powerCalculationModeSetToAuto!: boolean;
  private _settingsTimeoutHandle!: NodeJS.Timeout;
  // False until the hub has answered. Nothing is written before that.
  private _hasStatus = false;

  private isSolarRole(): boolean {
    return this._settings.energyRole === 'solarpanel';
  }

  /**
   * A Harvi can clamp the grid feed or a solar inverter, and Homey Energy treats those
   * as opposites: a `cumulative` sensor is always booked as household consumption, while
   * generation requires the `solarpanel` class with a positive measure_power. Apply the
   * user's choice at runtime so existing devices switch over without re-pairing.
   */
  private async applyEnergyRole(): Promise<void> {
    const isSolar = this.isSolarRole();
    const deviceClass = isSolar ? 'solarpanel' : 'sensor';
    try {
      if (this.getClass() !== deviceClass) {
        await this.setClass(deviceClass);
        this.log(`Device class set to '${deviceClass}'`);
      }
      // setEnergy overwrites the whole energy object, so the house meter role has to
      // restore the manifest definition. The solar role must not be cumulative, so it
      // simply leaves the property out.
      const energy = isSolar
        ? { meterPowerExportedCapability: 'meter_power' }
        : this.driver?.manifest.energy;
      // getEnergy only returns a previously set override, so this also picks up devices
      // that have never had one and still run on the manifest definition.
      if (stableStringify(this.getEnergy()) !== stableStringify(energy)) {
        await this.setEnergy(energy);
        this.log(`Energy object set to`, energy);
      }
    } catch (error) {
      this.logError(`Failed to apply energy role '${deviceClass}':`, error);
    }
  }

  /**
   * onInit is called when the device is initialized.
   */
  public async onInit() {

    // Make sure capabilities are up to date.
    await this.updateCapabilities();

    this._settings = this.getSettings();
    await this.applyEnergyRole();
    this.identify();
    this.log(`Device ID: ${this.deviceId}`);

    try {
      const harvi = await this.readStatus<Harvi>();
      if (harvi) {
        this.calculateValues(harvi);
      }
    } catch (error) {
      this.logError(error);
    }

    this.startDataUpdates();

    await this.fillSiteSettings();

    // Set capabilities
    if (this._hasStatus)
      this.setCapabilityValues();

    this.registerCapabilityListener('button.reset_meter', () => this.resetEnergyMeters());
    this.registerCapabilityListener('button.reload_capabilities', async () => {
      this.reloadCapabilities().catch(this.logError);
    });

    this.log('HarviDevice has been initialized');
  }

  /**
   * Reset the total, imported and exported energy meters.
   */
  public async resetEnergyMeters(): Promise<void> {
    for (const cap of ['meter_power', 'meter_power.imported', 'meter_power.exported']) {
      if (this.hasCapability(cap))
        await this.setCapabilityValue(cap, 0);
    }
  }

  private calculateValues(harvi: Harvi) {
    this._hasStatus = true;
    // The CT types do not get old, unlike the power readings.
    this._ectt1 = harvi.ectt1;
    this._ectt2 = harvi.ectt2;
    this._ectt3 = harvi.ectt3;
    // A Harvi is powered by the current in its CT clamps. When it measures
    // solar panels only, it goes offline at night and the server keeps
    // reporting its last (non-zero) values. Treat stale reports as zero,
    // like the myenergi app does.
    if (isDataStale(harvi.dat, harvi.tim)) {
      if (!this._dataIsStale) {
        this._dataIsStale = true;
        this.log(`Harvi data is stale (last report ${harvi.dat} ${harvi.tim} UTC), reporting zero power.`);
      }
      this._ectp1 = 0;
      this._ectp2 = 0;
      this._ectp3 = 0;
      this._power = 0;
      return;
    }
    if (this._dataIsStale) {
      this._dataIsStale = false;
      this.log('Harvi data is fresh again.');
    }
    this._ectp1 = harvi.ectp1;
    this._ectp2 = harvi.ectp2;
    this._ectp3 = harvi.ectp3;
    this._power = 0;

    if ((this._settings.powerCalculationMode === 'automatic')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT1)) {
      this._power += harvi.ectp1 ? harvi.ectp1 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT2)) {
      this._power += harvi.ectp2 ? harvi.ectp2 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT3)) {
      this._power += harvi.ectp3 ? harvi.ectp3 : 0;
    }

    if (this._settings.showNegativeValues === false) {
      this._power = this._power > 0 ? this._power : 0;
    }

    if (this._powerCalculationModeSetToAuto) {
      this._powerCalculationModeSetToAuto = false;
      const tmpSettings =
      {
        includeCT1: true,
        includeCT2: true,
        includeCT3: true,
      };
      // setSettings throws while onSettings is still pending (the settings
      // dialog that triggered auto mode awaits a cloud call), so retry on
      // the next data update instead of crashing.
      this.setSettings(tmpSettings).catch((error: unknown) => {
        this._powerCalculationModeSetToAuto = true;
        this.logError(error);
      });
    }

  }

  private setCapabilityValues() {
    this.updateCapability('measure_power_ct1', this._ectp1 ? this._ectp1 : 0).catch(this.logError);
    this.updateCapability('measure_power_ct2', this._ectp2 ? this._ectp2 : 0).catch(this.logError);
    this.updateCapability('measure_power_ct3', this._ectp3 ? this._ectp3 : 0).catch(this.logError);
    this.updateCapability('ct1_type', this._ectt1).catch(this.logError);
    this.updateCapability('ct2_type', this._ectt2).catch(this.logError);
    this.updateCapability('ct3_type', this._ectt3).catch(this.logError);
    this.updateCapability('measure_power', this._power ? this._power : 0).catch(this.logError);

    const maxGap = this.maxEnergyGapSeconds;
    const meter_power = calculateEnergy(this._lastEnergyCalculation, this._lastPowerMeasurement, this._power, this.getCapabilityValue('meter_power'), maxGap);

    // Calculate imported and exported energy for Homey Energy Hub.
    // Positive power means importing from grid, negative means exporting to grid;
    // both meters advance every update, split at the crossing when the sign flips.
    if (this.hasCapability('meter_power.imported') && this.hasCapability('meter_power.exported')) {
      const { imported, exported } = calculateDirectionalEnergy(this._lastEnergyCalculation, this._lastPowerMeasurement, this._power, maxGap);
      const currentImported = this.getCapabilityValue('meter_power.imported') || 0;
      const currentExported = this.getCapabilityValue('meter_power.exported') || 0;
      this.updateCapability('meter_power.imported', currentImported + imported).catch(this.logError);
      this.updateCapability('meter_power.exported', currentExported + exported).catch(this.logError);
    }

    this._lastPowerMeasurement = this._power;
    this._lastEnergyCalculation = new Date();

    this.updateCapability('meter_power', meter_power).catch(this.logError);
  }

  protected dataUpdated(data: HarviData[]) {
    if (process.env.DEBUG === '1') this.log('Received data from driver.');
    if (data) {
      data.forEach(harvi => {
        if (harvi && harvi.sno === this.deviceId) {
          try {
            this.calculateValues(harvi);
            this.setCapabilityValues();
          } catch (error) {
            this.logError(error);
          }
        }
      });
    }
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  public async onAdded() {
    this.log('HarviDevice has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  public async onSettings({ oldSettings, newSettings, changedKeys }: {
    oldSettings: HarviSettings;
    newSettings: HarviSettings;
    changedKeys: string[];
  }): Promise<string | void> {
    this.log(`HarviDevice settings where changed: ${changedKeys} - ${oldSettings} - ${newSettings}`);
    if (changedKeys.includes('showNegativeValues')) {
      this._settings.showNegativeValues = newSettings.showNegativeValues;
    }
    if (changedKeys.includes('energyRole')) {
      this._settings.energyRole = newSettings.energyRole;
      await this.applyEnergyRole();
    }
    if (changedKeys.includes('powerCalculationMode')) {
      this._settings.powerCalculationMode = newSettings.powerCalculationMode;
      if (newSettings.powerCalculationMode === "automatic") {
        this._powerCalculationModeSetToAuto = true;
        const harvi = await this.myenergiClient?.getStatusHarvi(this.deviceId).catch(this.logError);
        if (harvi) {
          this.log(harvi);
          this._settings.includeCT1 = harvi.ectt1 === 'Internal Load';
          this._settings.includeCT2 = harvi.ectt2 === 'Internal Load';
          this._settings.includeCT3 = harvi.ectt3 === 'Internal Load';
        }
      }
    }
    if (newSettings.powerCalculationMode === "manual") {
      // The checkboxes can change while the mode stays manual.
      this._powerCalculationModeSetToAuto = false;
      this._settings.includeCT1 = newSettings.includeCT1;
      this._settings.includeCT2 = newSettings.includeCT2;
      this._settings.includeCT3 = newSettings.includeCT3;
    }
    if (changedKeys.includes('totalEnergyOffset')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power');
      this.setCapabilityValue('meter_power', prevEnergy + (newSettings.totalEnergyOffset ? newSettings.totalEnergyOffset : 0));
      this._settings.totalEnergyOffset = 0;
      // Reset the total energy offset after one second
      this._settingsTimeoutHandle = setTimeout(() => {
        this.setSettings({ totalEnergyOffset: 0 }).catch(this.logError);
        clearTimeout(this._settingsTimeoutHandle);
      }, 1000);
    }
    if (changedKeys.includes('siteName')) {
      this._settings.siteName = newSettings.siteName;
      await this.myenergiClient?.setAppKey("siteName", newSettings.siteName as string).catch(this.logError);
    }
  }

}

module.exports = HarviDevice;
