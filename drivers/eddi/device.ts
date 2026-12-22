import { Device } from 'homey';
import { EddiBoost, EddiMode, EddiHeaterStatus, MyEnergi, Eddi } from 'myenergi-api';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import { MyEnergiApp } from '../../app';
import { DataCallbackFunction } from '../../dataCallbackFunction';
import { EddiSettings } from '../../models/EddiSettings';
import { calculateEnergy, isCommandSuccessful } from '../../tools';
import { EddiDriver } from './driver';
import { EddiData } from "./EddiData";

export class EddiDevice extends Device {

  private _dataCallback?: DataCallbackFunction;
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

  private _lastEnergyCalculation: Date = new Date();
  private _lastCT1Power = 0;
  private _lastCT2Power = 0;
  private _lastCT3Power = 0;
  private _lastGeneratedPower = 0;
  private _lastDivertedPower = 0;

  private _settingsTimeoutHandle?: NodeJS.Timeout;

  public deviceId!: string;
  public myenergiClientId!: string;

  /**
   * The myenergi API client of this device's hub. Looked up on every use, since
   * the app replaces its clients when the hub credentials change.
   */
  public get myenergiClient(): MyEnergi | undefined {
    return (this.homey.app as MyEnergiApp).clients[this.myenergiClientId];
  }

  /**
   * onInit is called when the device is initialized.
   */
  public async onInit() {
    // Make sure capabilities are up to date.
    if (this.detectCapabilityChanges()) {
      await this.InitializeCapabilities().catch(this.error);
    }

    this._settings = this.getSettings();
    await this.applyEnergyRole();
    this._dataCallback = (data: EddiData[]) => this.dataUpdated(data);
    (this.driver as EddiDriver).registerDataUpdateCallback(this._dataCallback);
    this.deviceId = this.getData().id;
    this.myenergiClientId = this.getStoreValue('myenergiClientId');

    try {
      const eddi = await this.myenergiClient?.getStatusEddi(this.deviceId);
      if (eddi) {
        this.calculateValues(eddi, true); // P=U*I -> I=P/U
        this._lastHeaterStatus = this._heaterStatus;
      }
    } catch (error) {
      this.error(error);
    }

    if (this._settings && (!this._settings.siteName || !this._settings.hubSerial || !this._settings.eddiSerial)) {
      try {
        const { siteNameResult, eddiNameResult: eddiNameResult } = await (this.driver as EddiDriver).getDeviceAndSiteName(this.myenergiClient as MyEnergi, this.deviceId);
        const hubSerial = Object.keys(siteNameResult)[0];
        const siteName = Object.values(siteNameResult)[0][0].val;
        const eddiSerial = eddiNameResult[0]?.key;
        await this.setSettings({
          siteName: siteName,
          hubSerial: hubSerial,
          eddiSerial: eddiSerial,
        } as EddiSettings).catch(this.error);

      } catch (error) {
        this.error(error);
      }
    }

    this.setCapabilityValues();
    this.log(`Status: ${this._heaterStatus}`);

    this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));

    this.registerCapabilityListener('button.reset_meter', async () => {
      this.setCapabilityValue('meter_power', 0);
    });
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
      this.InitializeCapabilities();
    });

    this.log('EddiDevice has been initialized');
  }

  /**
   * Validate capabilities. Add new and delete removed capabilities.
   */
  private async InitializeCapabilities(): Promise<void> {
    await this.setUnavailable('Zappi is currently doing some maintenance taks and will be back shortly.').catch(this.error);
    this.log(`****** Initializing Zappi sensor capabilities ******`);
    const caps = this.getCapabilities();
    const tmpCaps: { [name: string]: unknown } = {};
    // Remove all capabilities in case the order has changed
    for (const cap of caps) {
      try {
        tmpCaps[cap] = this.getCapabilityValue(cap);
        await this.removeCapability(cap).catch(this.error);
        this.log(`*** ${cap} - Removed`);
      } catch (error) {
        this.error(error);
      }
    }
    // Re-apply all capabilities.
    for (const cap of (this.driver as EddiDriver).capabilities) {
      try {
        if (this.hasCapability(cap))
          continue;
        await this.addCapability(cap).catch(this.error);
        if (tmpCaps[cap] !== undefined && tmpCaps[cap] !== null)
          this.setCapabilityValue(cap, tmpCaps[cap]);
        this.log(`*** ${cap} - Added`);
      } catch (error) {
        this.error(error);
      }
    }
    this.log(`****** Sensor capability initialization complete ******`);
    this.setAvailable().catch(this.error);
  }

  /**
   * Validate capabilities. Add new and delete removed capabilities.
   */
  private detectCapabilityChanges(): boolean {
    let result = false;
    this.log(`Detecting Zappi capability changes...`);
    const caps = this.getCapabilities();
    for (const cap of caps) {
      if (!(this.driver as EddiDriver).capabilities.includes(cap)) {
        this.log(`Zappi capability ${cap} was removed.`);
        result = true;
      }
    }
    for (const cap of (this.driver as EddiDriver).capabilities) {
      if (!this.hasCapability(cap)) {
        this.log(`Eddi capability ${cap} was added.`);
        result = true;
      }
    }
    if (!result) {
      // The Homey app derives the default picker from the capability order,
      // so an order change must also trigger a rebuild.
      const driverCaps = (this.driver as EddiDriver).capabilities;
      if (caps.some((cap, i) => cap !== driverCaps[i])) {
        this.log('Eddi capability order changed.');
        result = true;
      }
    }
    if (!result)
      this.log('No changes in capabilities.');
    return result;
  }

  private calculateValues(eddi: Eddi, initializing = false) {
    this._onOff = (eddi.sta === EddiHeaterStatus.Stopped) ? EddiMode.Off : EddiMode.On;
    this._heaterStatus = eddi.sta;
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
    const heating = eddi.sta === EddiHeaterStatus.Diverting || eddi.sta === EddiHeaterStatus.Boost;
    this._heater1Name = this._heater1BaseName + (heating && eddi.hno === 1 ? ': ON' : ': OFF');
    this._heater2Name = this._heater2BaseName + (heating && eddi.hno === 2 ? ': ON' : ': OFF');
    this._systemVoltage = eddi.vol ? (eddi.vol / 10) : 0;
    this._systemFrequency = eddi.frq;
    this._generatedPower = eddi.gen ? eddi.gen : 0;
    this._divertedPower = eddi.div ? eddi.div : 0;
    this._gridPower = eddi.grd ? eddi.grd : 0;
    this._ct1Current = (this._systemVoltage > 0) ? (this._ct1Power / this._systemVoltage) : 0; // P=U*I -> I=P/U
    this._ct2Current = (this._systemVoltage > 0) ? (this._ct2Power / this._systemVoltage) : 0; // P=U*I -> I=P/U
    this._ct3Current = (this._systemVoltage > 0) ? (this._ct3Power / this._systemVoltage) : 0; // P=U*I -> I=P/U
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
        this.error(error);
      });
    }
  }

  /**
   * Apply the Homey Energy role from the device settings. In the default
   * "house_meter" role the Eddi keeps its historic behavior: measure_power
   * is the grid flow and meter_power acts as the home's cumulative meter.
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
        await this.setEnergy({
          cumulative: true,
          cumulativeCapability: 'meter_power',
          cumulativeImportedCapability: 'meter_power',
          cumulativeExportedCapability: 'meter_power',
        });
        await this.setCapabilityOptions('measure_power', {
          title: {
            en: 'Grid power', no: 'Netteffekt', nl: 'Netvermogen', sv: 'Näteffekt', de: 'Netzleistung',
          },
        });
      }
    } catch (error) {
      this.error(error);
    }
  }

  private isHeaterRole(): boolean {
    return this._settings.energyRole === 'heater';
  }

  /**
   * Whether a CT should be included in the total energy calculation.
   * Automatic mode includes CTs reported as "Internal Load"; manual mode
   * follows the checkboxes in the advanced settings.
   */
  private includeCT(ctType: string, includeSetting?: boolean): boolean {
    if (this._settings.powerCalculationMode === 'manual') {
      return includeSetting === true;
    }
    return ctType === 'Internal Load';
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
    }).catch(this.error);
  }

  private setCapabilityValues() {
    this.setCapabilityValue('onoff', this._onOff !== EddiMode.Off).catch(this.error);
    this.setCapabilityValue('measure_temperature.tp1', this._tp1).catch(this.error);
    this.setCapabilityValue('measure_temperature.tp2', this._tp2).catch(this.error);
    this.setCapabilityValue('heater_status', `${this._heaterStatus}`).catch(this.error);
    this.setCapabilityValue('heater_1_name', `${this._heater1Name}`).catch(this.error);
    this.setCapabilityValue('heater_2_name', `${this._heater2Name}`).catch(this.error);
    this.setCapabilityValue('measure_voltage', this._systemVoltage).catch(this.error);
    this.setCapabilityValue('measure_frequency', this._systemFrequency).catch(this.error);
    this.setCapabilityValue('ct1_type', this._ct1Type).catch(this.error);
    this.setCapabilityValue('ct2_type', this._ct2Type).catch(this.error);
    this.setCapabilityValue('ct3_type', this._ct3Type).catch(this.error);
    this.setCapabilityValue('measure_power_ct1', this._ct1Power).catch(this.error);
    this.setCapabilityValue('measure_power_ct2', this._ct2Power).catch(this.error);
    this.setCapabilityValue('measure_power_ct3', this._ct3Power).catch(this.error);
    this.setCapabilityValue('measure_current_ct1', this._ct1Current).catch(this.error);
    this.setCapabilityValue('measure_current_ct2', this._ct2Current).catch(this.error);
    this.setCapabilityValue('measure_current_ct3', this._ct3Current).catch(this.error);
    this.setCapabilityValue('measure_power', this.isHeaterRole() ? this._divertedPower : this._gridPower).catch(this.error);
    this.setCapabilityValue('measure_power_generated', this._generatedPower).catch(this.error);
    this.setCapabilityValue('measure_power_diverted', this._divertedPower).catch(this.error);

    const maxGap = (this.homey.app as MyEnergiApp).maxEnergyGapSeconds;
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
    this._lastEnergyCalculation = new Date();

    this.setCapabilityValue('meter_power_ct1', meter_power_ct1_prev + meter_power_ct1).catch(this.error);
    this.setCapabilityValue('meter_power_ct2', meter_power_ct2_prev + meter_power_ct2).catch(this.error);
    this.setCapabilityValue('meter_power_ct3', meter_power_ct3_prev + meter_power_ct3).catch(this.error);
    this.setCapabilityValue('meter_power_generated', meter_power_gen_prev + meter_power_gen).catch(this.error);
    this.setCapabilityValue('meter_power_diverted', meter_power_div_prev + meter_power_div).catch(this.error);

    // Only CTs selected for the power calculation contribute to the total
    // energy (the per-CT meters above always accumulate for reference).
    const meter_power_total =
      (this.includeCT(this._ct1Type, this._settings.includeCT1) ? meter_power_ct1 : 0)
      + (this.includeCT(this._ct2Type, this._settings.includeCT2) ? meter_power_ct2 : 0)
      + (this.includeCT(this._ct3Type, this._settings.includeCT3) ? meter_power_ct3 : 0)
      - meter_power_gen;
    this.setCapabilityValue('meter_power', meter_power_prev + meter_power_total).catch(this.error);
  }

  private validateCapabilities() {
    this.log(`Validating Eddi capabilities...`);
    const caps = this.getCapabilities();
    caps.forEach(async cap => {
      if (!(this.driver as EddiDriver).capabilities.includes(cap)) {
        try {
          await this.removeCapability(cap);
          this.log(`${cap} - Removed`);
        } catch (error) {
          this.error(error);
        }
      }
    });
    (this.driver as EddiDriver).capabilities.forEach(async cap => {
      try {
        if (!this.hasCapability(cap)) {
          await this.addCapability(cap);
          this.log(`${cap} - Added`);
        } else {
          this.log(`${cap} - OK`);
        }
      } catch (error) {
        this.error(error);
      }
    });
  }

  private dataUpdated(data: EddiData[]) {
    if (process.env.DEBUG === '1') this.log('Received data from driver.');
    if (data) {
      data.forEach((eddi: EddiData) => {
        if (eddi && eddi.sno === this.deviceId) {
          try {
            this._lastHeaterStatus = eddi.sta;
            this.calculateValues(eddi)
            this.setCapabilityValues();
          } catch (error) {
            this.error(error);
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
      this.error(`Switching the Eddi ${isOn ? 'on' : 'off'} failed:\n${error}`);
      throw new Error(`Switching the Eddi ${isOn ? 'on' : 'off'} failed.`, { cause: error });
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
      this.error(`Starting boost on heater ${heater} failed:\n${error}`);
      throw new Error(`Starting the boost on heater ${heater} failed. Please check that the heater is connected and boostable.`, { cause: error });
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
      this.error(`Stopping boost on heater ${heater} failed:\n${error}`);
      throw new Error(`Stopping the boost on heater ${heater} failed.`, { cause: error });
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
    this.setCapabilityValue('onoff', value).catch(this.error);
    this.setCapabilityValue('heater_status', value ? `${this._lastHeaterStatus}` : `${EddiHeaterStatus.Stopped}`).catch(this.error);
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
        const eddi = await this.myenergiClient?.getStatusEddi(this.deviceId).catch(this.error);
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
    if (changedKeys.includes('energyRole')) {
      this._settings.energyRole = newSettings.energyRole;
      await this.applyEnergyRole();
      this.setCapabilityValue('measure_power', this.isHeaterRole() ? this._divertedPower : this._gridPower).catch(this.error);
    }
    if (changedKeys.includes('siteName')) {
      this._settings.siteName = newSettings.siteName;
      await this.myenergiClient?.setAppKey("siteName", newSettings.siteName as string).catch(this.error);
    }

    // Reset energy offset settings after one second to prevent potential conflicts.
    this._settingsTimeoutHandle = setTimeout(() => {
      this.setSettings({ energyOffsetTotal: 0, energyOffsetCT1: 0, energyOffsetCT2: 0, energyOffsetCT3: 0, energyOffsetGenerated: 0 }).catch(this.error);
      clearTimeout(this._settingsTimeoutHandle);
    }, 1000);
  }
  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  public async onRenamed(name: string) {
    const result = await this.myenergiClient?.setAppKey(`E${this.deviceId}`, name).catch(this.error) as KeyValue[];
    if (result && result.length && result[0].val === name)
      this.log(`EddiDevice was renamed to ${name}`);
    else
      this.error(`Failed to rename EddiDevice to ${name} at myenergi`);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  public async onDeleted() {
    if (this._dataCallback)
      (this.driver as EddiDriver).removeDataUpdateCallback(this._dataCallback);
    this.log('EddiDevice has been deleted');
  }

}

module.exports = EddiDevice;
