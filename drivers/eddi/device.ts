import { MyEnergiDevice } from '../../services/MyEnergiDevice';
import { EddiBoost, EddiMode, EddiHeaterStatus, Eddi } from 'myenergi-api';
import { EddiSettings } from '../../models/EddiSettings';
import { calculateDirectionalEnergy, calculateEnergy, COMMAND_SETTLE_MS, isCommandSuccessful } from '../../tools';
import { EddiDriver } from './driver';
import { EddiData } from "./EddiData";

const isHeatingStatus = (status: EddiHeaterStatus): boolean =>
  status === EddiHeaterStatus.Diverting || status === EddiHeaterStatus.Boost;

export class EddiDevice extends MyEnergiDevice {

  protected readonly deviceType = 'eddi';
  private _onOff: EddiMode = EddiMode.Off;
  private _heaterStatus: EddiHeaterStatus = EddiHeaterStatus.Boost;
  private _lastHeaterStatus: EddiHeaterStatus = EddiHeaterStatus.Boost;
  private _systemVoltage = 0;
  private _systemFrequency = 0.0;
  private _ct1Type = 'None';
  private _ct2Type = 'None';
  private _ct3Type = 'None';
  private _ct1Power = 0;
  private _ct2Power = 0;
  private _ct3Power = 0;
  private _heater1BaseName = 'Heater 1';
  private _heater2BaseName = 'Heater 2';
  private _heater1Name = 'Heater 1';
  private _heater2Name = 'Heater 2';
  private _ct1Current = 0;
  private _ct2Current = 0;
  private _ct3Current = 0;
  private _gridPower = 0;
  private _generatedPower = 0;
  private _divertedPower = 0;
  private _tp1: number | null = null;
  private _tp2: number | null = null;
  private _settings!: EddiSettings;
  private _powerCalculationModeSetToAuto!: boolean;
  // False until the hub has answered. Nothing is written before that.
  private _hasStatus = false;
  private _modeCommandedAt = 0;
  // The last status from the hub. A command here does not change it.
  private _reportedStatus: EddiHeaterStatus | null = null;

  public get isHeating(): boolean {
    return isHeatingStatus(this._heaterStatus);
  }

  /**
   * Give an error until the hub has answered. The values are only defaults then,
   * and a flow condition would answer from them.
   */
  public requireStatus(): void {
    if (!this._hasStatus)
      throw new Error(this.homey.__('errors.noStatusYet'));
  }

  private _lastEnergyCalculation: Date = new Date();
  private _lastCT1Power = 0;
  private _lastCT2Power = 0;
  private _lastCT3Power = 0;
  private _lastGeneratedPower = 0;
  private _lastDivertedPower = 0;
  private _lastGridPower = 0;

  private _settingsTimeoutHandle?: NodeJS.Timeout;

  /**
   * onInit is called when the device is initialized.
   */
  public async onInit() {
    // Make sure capabilities are up to date.
    await this.updateCapabilities();

    this._settings = this.getSettings();
    await this.applyEnergyRole();
    this.identify();

    try {
      const eddi = await this.readStatus<Eddi>();
      if (eddi) {
        this.calculateValues(eddi, true); // P=U*I -> I=P/U
      }
    } catch (error) {
      this.logError(error);
    }

    this.startDataUpdates();

    await this.fillSiteSettings();

    if (this._hasStatus)
      this.setCapabilityValues();
    this.log(`Status: ${this._heaterStatus}`);

    this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));

    this.registerCapabilityListener('button.reset_meter', () => this.resetTotalMeters());
    this.registerCapabilityListener('button.reset_meter_ct1', async () => {
      this.setCapabilityValue('meter_power_ct1', 0);
    });
    this.registerCapabilityListener('button.reset_meter_ct2', async () => {
      this.setCapabilityValue('meter_power_ct2', 0);
    });
    this.registerCapabilityListener('button.reset_meter_ct3', async () => {
      this.setCapabilityValue('meter_power_ct3', 0);
    });
    this.registerCapabilityListener('button.reset_meter_generated', async () => {
      this.setCapabilityValue('meter_power_generated', 0);
    });
    this.registerCapabilityListener('button.reset_meter_diverted', async () => {
      this.setCapabilityValue('meter_power_diverted', 0);
    });
    this.registerCapabilityListener('button.reload_capabilities', async () => {
      this.reloadCapabilities().catch(this.logError);
    });

    this.log('EddiDevice has been initialized');
  }

  private calculateValues(eddi: Eddi, initializing = false) {
    // Shortly after a command, the status can still have the old mode.
    if (Date.now() - this._modeCommandedAt >= COMMAND_SETTLE_MS) {
      this._onOff = (eddi.sta === EddiHeaterStatus.Stopped) ? EddiMode.Off : EddiMode.On;
      this._heaterStatus = this._lastHeaterStatus = eddi.sta;
      this.triggerStatusFlows(eddi.sta);
    }
    this._ct1Power = eddi.ectp1 ? eddi.ectp1 : 0;
    this._ct2Power = eddi.ectp2 ? eddi.ectp2 : 0;
    this._ct3Power = eddi.ectp3 ? eddi.ectp3 : 0;
    this._ct1Type = eddi.ectt1;
    this._ct2Type = eddi.ectt2;
    this._ct3Type = eddi.ectt3;
    if (eddi.ht1) this._heater1BaseName = eddi.ht1;
    if (eddi.ht2) this._heater2BaseName = eddi.ht2;
    // hno is only the *selected* heater; it is actually heating only while
    // the Eddi is diverting or boosting.
    const heating = this.isHeating;
    this._heater1Name = this._heater1BaseName + (heating && eddi.hno === 1 ? ': ON' : ': OFF');
    this._heater2Name = this._heater2BaseName + (heating && eddi.hno === 2 ? ': ON' : ': OFF');
    this._systemVoltage = eddi.vol ? (eddi.vol / 10) : 0;
    this._systemFrequency = eddi.frq;
    this._generatedPower = eddi.gen ? eddi.gen : 0;
    this._divertedPower = eddi.div ? eddi.div : 0;
    this._gridPower = eddi.grd ? eddi.grd : 0;
    this._ct1Current = (this._systemVoltage > 0) ? Math.round(this._ct1Power / this._systemVoltage * 100) / 100 : 0; // P=U*I -> I=P/U
    this._ct2Current = (this._systemVoltage > 0) ? Math.round(this._ct2Power / this._systemVoltage * 100) / 100 : 0; // P=U*I -> I=P/U
    this._ct3Current = (this._systemVoltage > 0) ? Math.round(this._ct3Power / this._systemVoltage * 100) / 100 : 0; // P=U*I -> I=P/U
    const lastTp1 = this._tp1;
    const lastTp2 = this._tp2;
    this._tp1 = this.getValidTemperature(eddi.tp1);
    this._tp2 = this.getValidTemperature(eddi.tp2);
    if (!initializing) {
      this.triggerTemperatureChangedFlow('1', this._tp1, lastTp1);
      this.triggerTemperatureChangedFlow('2', this._tp2, lastTp2);
    }

    if (this._powerCalculationModeSetToAuto) {
      this._powerCalculationModeSetToAuto = false;
      const tmpSettings =
      {
        includeCT1: eddi.ectt1 === 'Internal Load',
        includeCT2: eddi.ectt2 === 'Internal Load',
        includeCT3: eddi.ectt3 === 'Internal Load',
      };
      // setSettings throws while onSettings is still pending (the settings
      // dialog that triggered auto mode awaits a cloud call), so retry on
      // the next data update instead of crashing.
      this.setSettings(tmpSettings).catch((error: unknown) => {
        this._powerCalculationModeSetToAuto = true;
        this.logError(error);
      });
    }
    this._hasStatus = true;
  }

  /** Trigger the flows for what has changed since the last status from the hub. */
  private triggerStatusFlows(status: EddiHeaterStatus): void {
    const last = this._reportedStatus;
    this._reportedStatus = status;
    if (last === null || status === last)
      return;
    const heating = isHeatingStatus(status);
    const heatingChanged = heating !== isHeatingStatus(last);
    this.driver.ready().then(() => {
      const driver = this.driver as EddiDriver;
      if (heatingChanged)
        driver.triggerHeatingFlow(this, heating);
      if (status === EddiHeaterStatus.Hot)
        driver.triggerMaxTemperatureFlow(this);
    }).catch(this.logError);
  }

  /** Reset the total meter, and the meters of the energy from and to the grid. */
  public async resetTotalMeters(): Promise<void> {
    for (const cap of ['meter_power', 'meter_power.imported', 'meter_power.exported']) {
      if (this.hasCapability(cap))
        await this.setCapabilityValue(cap, 0);
    }
  }

  /**
   * Apply the Homey Energy role from the device settings. In the default
   * "house_meter" role measure_power is the grid flow. Homey Energy reads the
   * meters of the energy from and to the grid, except in manual mode, where
   * it reads meter_power so that the CT checkboxes count there.
   * In the opt-in "heater" role the device reports its own consumption
   * (the diverted heating power) instead, like a regular appliance.
   */
  private async applyEnergyRole(): Promise<void> {
    try {
      if (this.isHeaterRole()) {
        await this.setEnergy({ cumulative: false });
        await this.setCapabilityOptions('measure_power', {
          title: {
            en: 'Heating power', no: 'Varmeeffekt', nl: 'Verwarmingsvermogen', sv: 'Värmeeffekt', de: 'Heizleistung',
          },
        });
      } else {
        const manual = this._settings.powerCalculationMode === 'manual';
        await this.setEnergy({
          cumulative: true,
          cumulativeImportedCapability: manual ? 'meter_power' : 'meter_power.imported',
          cumulativeExportedCapability: manual ? 'meter_power' : 'meter_power.exported',
        });
        await this.setCapabilityOptions('measure_power', {
          title: {
            en: 'Grid power', no: 'Netteffekt', nl: 'Netvermogen', sv: 'Näteffekt', de: 'Netzleistung',
          },
        });
      }
    } catch (error) {
      this.logError(error);
    }
  }

  private isHeaterRole(): boolean {
    return this._settings.energyRole === 'heater';
  }

  /**
   * Temperature probes report -1 when no probe is connected and 127 when
   * the reading is invalid. Return null for those so the sensor shows as
   * unknown instead of a bogus temperature.
   */
  private getValidTemperature(value?: number): number | null {
    return (value === undefined || value === null || value <= -1 || value >= 127) ? null : value;
  }

  /**
   * Trigger the temperature probe flow when a probe reports a new reading.
   * A probe that is not connected reads as null, so only actual readings
   * are relayed to flows.
   * @param probe Probe number ('1' or '2'), matching the flow card dropdown
   * @param temperature The new temperature, or null when no probe is connected
   * @param lastTemperature The previously reported temperature
   */
  private triggerTemperatureChangedFlow(probe: string, temperature: number | null, lastTemperature: number | null): void {
    if (temperature === null || temperature === lastTemperature) {
      return;
    }
    const tokens = { temperature: temperature };
    const state = { probe: probe };

    this.driver.ready().then(() => {
      (this.driver as EddiDriver).triggerTemperatureChangedFlow(this, tokens, state);
    }).catch(this.logError);
  }

  private setCapabilityValues() {
    this.updateCapability('onoff', this._onOff !== EddiMode.Off).catch(this.logError);
    this.updateCapability('measure_temperature.tp1', this._tp1).catch(this.logError);
    this.updateCapability('measure_temperature.tp2', this._tp2).catch(this.logError);
    this.updateCapability('heater_status', `${this._heaterStatus}`).catch(this.logError);
    this.updateCapability('heater_1_name', `${this._heater1Name}`).catch(this.logError);
    this.updateCapability('heater_2_name', `${this._heater2Name}`).catch(this.logError);
    this.updateCapability('measure_voltage', this._systemVoltage).catch(this.logError);
    this.updateCapability('measure_frequency', this._systemFrequency).catch(this.logError);
    this.updateCapability('ct1_type', this._ct1Type).catch(this.logError);
    this.updateCapability('ct2_type', this._ct2Type).catch(this.logError);
    this.updateCapability('ct3_type', this._ct3Type).catch(this.logError);
    this.updateCapability('measure_power_ct1', this._ct1Power).catch(this.logError);
    this.updateCapability('measure_power_ct2', this._ct2Power).catch(this.logError);
    this.updateCapability('measure_power_ct3', this._ct3Power).catch(this.logError);
    this.updateCapability('measure_current_ct1', this._ct1Current).catch(this.logError);
    this.updateCapability('measure_current_ct2', this._ct2Current).catch(this.logError);
    this.updateCapability('measure_current_ct3', this._ct3Current).catch(this.logError);
    this.updateCapability('measure_power', this.isHeaterRole() ? this._divertedPower : this._gridPower).catch(this.logError);
    this.updateCapability('measure_power_generated', this._generatedPower).catch(this.logError);
    this.updateCapability('measure_power_diverted', this._divertedPower).catch(this.logError);

    const maxGap = this.maxEnergyGapSeconds;
    const meter_power_prev = this.getCapabilityValue('meter_power');
    const meter_power_ct1_prev = this.getCapabilityValue('meter_power_ct1');
    const meter_power_ct1 = calculateEnergy(this._lastEnergyCalculation, this._lastCT1Power, this._ct1Power, 0, maxGap);
    this._lastCT1Power = this._ct1Power;
    const meter_power_ct2_prev = this.getCapabilityValue('meter_power_ct2');
    const meter_power_ct2 = calculateEnergy(this._lastEnergyCalculation, this._lastCT2Power, this._ct2Power, 0, maxGap);
    this._lastCT2Power = this._ct2Power;
    const meter_power_ct3_prev = this.getCapabilityValue('meter_power_ct3');
    const meter_power_ct3 = calculateEnergy(this._lastEnergyCalculation, this._lastCT3Power, this._ct3Power, 0, maxGap);
    this._lastCT3Power = this._ct3Power;
    const meter_power_gen_prev = this.getCapabilityValue('meter_power_generated');
    const meter_power_gen = calculateEnergy(this._lastEnergyCalculation, this._lastGeneratedPower, this._generatedPower, 0, maxGap);
    this._lastGeneratedPower = this._generatedPower;
    const meter_power_div_prev = this.getCapabilityValue('meter_power_diverted') || 0;
    const meter_power_div = calculateEnergy(this._lastEnergyCalculation, this._lastDivertedPower, this._divertedPower, 0, maxGap);
    this._lastDivertedPower = this._divertedPower;
    const grid = calculateDirectionalEnergy(this._lastEnergyCalculation, this._lastGridPower, this._gridPower, maxGap);
    this._lastGridPower = this._gridPower;
    this._lastEnergyCalculation = new Date();

    this.updateCapability('meter_power_ct1', meter_power_ct1_prev + meter_power_ct1).catch(this.logError);
    this.updateCapability('meter_power_ct2', meter_power_ct2_prev + meter_power_ct2).catch(this.logError);
    this.updateCapability('meter_power_ct3', meter_power_ct3_prev + meter_power_ct3).catch(this.logError);
    this.updateCapability('meter_power_generated', meter_power_gen_prev + meter_power_gen).catch(this.logError);
    this.updateCapability('meter_power_diverted', meter_power_div_prev + meter_power_div).catch(this.logError);

    this.updateCapability('meter_power.imported', (this.getCapabilityValue('meter_power.imported') || 0) + grid.imported).catch(this.logError);
    this.updateCapability('meter_power.exported', (this.getCapabilityValue('meter_power.exported') || 0) + grid.exported).catch(this.logError);

    // As a heater, the total is what the heater has used. As a house meter, it
    // is the energy from the grid less the energy to it. In manual mode it is
    // the selected CTs less the generation instead.
    let meter_power_total = grid.imported - grid.exported;
    if (this.isHeaterRole())
      meter_power_total = meter_power_div;
    else if (this._settings.powerCalculationMode === 'manual')
      meter_power_total = (this._settings.includeCT1 ? meter_power_ct1 : 0)
        + (this._settings.includeCT2 ? meter_power_ct2 : 0)
        + (this._settings.includeCT3 ? meter_power_ct3 : 0)
        - meter_power_gen;
    this.updateCapability('meter_power', meter_power_prev + meter_power_total).catch(this.logError);
  }

  protected dataUpdated(data: EddiData[]) {
    if (process.env.DEBUG === '1') this.log('Received data from driver.');
    if (data) {
      data.forEach((eddi: EddiData) => {
        if (eddi && eddi.sno === this.deviceId) {
          try {
            // The first reading is not a change, so it starts no flows.
            this.calculateValues(eddi, !this._hasStatus);
            this.setCapabilityValues();
          } catch (error) {
            this.logError(error);
          }
        }
      });
    }
  }

  private async setEddiMode(isOn: boolean) {
    try {
      const result = await this.myenergiClient?.setEddiMode(this.deviceId, isOn ? EddiMode.On : EddiMode.Off);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }
      this.log(`Eddi was switched ${isOn ? 'on' : 'off'}`);
    } catch (error) {
      this.logError(`Switching the Eddi ${isOn ? 'on' : 'off'} failed:\n${error}`);
      throw new Error(this.homey.__(isOn ? 'errors.eddiSwitchOnFailed' : 'errors.eddiSwitchOffFailed'), { cause: error });
    }
  }

  /**
   * Start a manual boost on the given heater.
   * @param heater Heater number ('1' or '2')
   * @param minutes Boost duration in minutes
   */
  public async startBoost(heater: string, minutes: number): Promise<void> {
    const boost = heater === '2' ? EddiBoost.ManualHeater2 : EddiBoost.ManualHeater1;
    try {
      const result = await this.myenergiClient?.setEddiBoost(this.deviceId, boost, minutes);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }
      this.log(`Eddi boost started on heater ${heater} for ${minutes} minutes`);
    } catch (error) {
      this.logError(`Starting boost on heater ${heater} failed:\n${error}`);
      throw new Error(this.homey.__('errors.eddiBoostStartFailed', { heater }), { cause: error });
    }
  }

  /**
   * Cancel a running manual boost on the given heater.
   * @param heater Heater number ('1' or '2')
   */
  public async stopBoost(heater: string): Promise<void> {
    const boost = heater === '2' ? EddiBoost.CancelHeater2 : EddiBoost.CancelHeater1;
    try {
      const result = await this.myenergiClient?.setEddiBoost(this.deviceId, boost);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }
      this.log(`Eddi boost stopped on heater ${heater}`);
    } catch (error) {
      this.logError(`Stopping boost on heater ${heater} failed:\n${error}`);
      throw new Error(this.homey.__('errors.eddiBoostStopFailed', { heater }), { cause: error });
    }
  }

  /**
   * Event handler for onoff capability listener
   * @param value On or off
   * @param opts Options
   */
  public async onCapabilityOnoff(value: boolean, opts: unknown) {
    this.log(`onoff: ${value} - ${opts}`);
    await this.setEddiMode(value);
    this.setCapabilityValue('onoff', value).catch(this.logError);
    // The last status can be "stopped". Until the next reading it is then paused.
    const onStatus = this._lastHeaterStatus === EddiHeaterStatus.Stopped ? EddiHeaterStatus.Paused : this._lastHeaterStatus;
    // Kept also in the fields, so that a status shows the same values.
    this._onOff = value ? EddiMode.On : EddiMode.Off;
    this._heaterStatus = value ? onStatus : EddiHeaterStatus.Stopped;
    this._modeCommandedAt = Date.now();
    this.setCapabilityValue('heater_status', `${this._heaterStatus}`).catch(this.logError);
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  public async onAdded() {
    this.log('EddiDevice has been added');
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
    oldSettings: EddiSettings;
    newSettings: EddiSettings;
    changedKeys: string[];
  }): Promise<string | void> {
    this.log(`EddiDevice settings where changed: ${changedKeys} - ${oldSettings} - ${newSettings}`);
    if (changedKeys.includes('showNegativeValues')) {
      this._settings.showNegativeValues = newSettings.showNegativeValues;
    }
    if (changedKeys.includes('powerCalculationMode')) {
      this._settings.powerCalculationMode = newSettings.powerCalculationMode;
      if (newSettings.powerCalculationMode === "automatic") {
        this._powerCalculationModeSetToAuto = true;
        const eddi = await this.myenergiClient?.getStatusEddi(this.deviceId).catch(this.logError);
        if (eddi) {
          this.log(eddi);
          this._settings.includeCT1 = eddi.ectt1 === 'Internal Load';
          this._settings.includeCT2 = eddi.ectt2 === 'Internal Load';
          this._settings.includeCT3 = eddi.ectt3 === 'Internal Load';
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
    if (changedKeys.includes('energyOffsetTotal')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power');
      this.setCapabilityValue('meter_power', prevEnergy + (newSettings.energyOffsetTotal ? newSettings.energyOffsetTotal : 0));
      this._settings.energyOffsetTotal = 0;
    }
    if (changedKeys.includes('energyOffsetCT1')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power_ct1');
      this.setCapabilityValue('meter_power_ct1', prevEnergy + (newSettings.energyOffsetCT1 ? newSettings.energyOffsetCT1 : 0));
      this._settings.energyOffsetCT1 = 0;
    }
    if (changedKeys.includes('energyOffsetCT2')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power_ct2');
      this.setCapabilityValue('meter_power_ct2', prevEnergy + (newSettings.energyOffsetCT2 ? newSettings.energyOffsetCT2 : 0));
      this._settings.energyOffsetCT2 = 0;
    }
    if (changedKeys.includes('energyOffsetCT3')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power_ct3');
      this.setCapabilityValue('meter_power_ct3', prevEnergy + (newSettings.energyOffsetCT3 ? newSettings.energyOffsetCT3 : 0));
      this._settings.energyOffsetCT3 = 0;
    }
    if (changedKeys.includes('energyOffsetGenerated')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power_generated');
      this.setCapabilityValue('meter_power_generated', prevEnergy + (newSettings.energyOffsetGenerated ? newSettings.energyOffsetGenerated : 0));
      this._settings.energyOffsetGenerated = 0;
    }
    if (changedKeys.includes('energyRole') || changedKeys.includes('powerCalculationMode')) {
      this._settings.energyRole = newSettings.energyRole;
      await this.applyEnergyRole();
      this.setCapabilityValue('measure_power', this.isHeaterRole() ? this._divertedPower : this._gridPower).catch(this.logError);
    }
    if (changedKeys.includes('siteName')) {
      this._settings.siteName = newSettings.siteName;
      await this.myenergiClient?.setAppKey("siteName", newSettings.siteName as string).catch(this.logError);
    }

    // Reset energy offset settings after one second to prevent potential conflicts.
    this._settingsTimeoutHandle = setTimeout(() => {
      this.setSettings({ energyOffsetTotal: 0, energyOffsetCT1: 0, energyOffsetCT2: 0, energyOffsetCT3: 0, energyOffsetGenerated: 0 }).catch(this.logError);
      clearTimeout(this._settingsTimeoutHandle);
    }, 1000);
  }
}

module.exports = EddiDevice;
