import { Device } from 'homey';
import { AccountVehicle, MyEnergi, MyEnergiAccount, Zappi, ZappiBoostMode, ZappiChargeMode, ZappiPhaseSetting, ZappiStatus } from 'myenergi-api';
import { KeyValue } from 'myenergi-api/dist/src/models/KeyValue';
import { MyEnergiApp } from '../../app';
import { DataCallbackFunction } from '../../dataCallbackFunction';
import { ZappiSettings } from '../../models/ZappiSettings';
import { calculateEnergy, isCommandSuccessful } from '../../tools';
import { ZappiDriver } from './driver';
import { ZappiBoostModeText } from './ZappiBoostModeText';
import { ZappiChargeModeText } from './ZappiChargeModeText';
import { ZappiData } from "./ZappiData";
import { ZappiDeviceState } from './ZappiDeviceState';
import { ZappiPhaseSettingText } from './ZappiPhaseSettingText';
import { ZappiStatusText } from './ZappiStatusText';

// Single charges set from Homey carry this name, so they can be replaced
// and removed without touching the ones made in the myenergi app.
const SINGLE_CHARGE_NAME = 'Homey';
// myenergi can report the old value for a short while after a command, which
// must not be taken for a change back.
const COMMAND_SETTLE_MS = 30 * 1000;
const ACCOUNT_REQUIRED_MESSAGE = 'Single charge needs your myenergi account sign-in. Add it under the myenergi app settings.';

export class ZappiDevice extends Device {

  private _accountDeviceId = '';
  private _accountDeviceIdClient?: MyEnergiAccount;

  private _dataCallback?: DataCallbackFunction;
  private _chargeMode: ZappiChargeMode = ZappiChargeMode.Fast;
  public get chargeMode(): ZappiChargeMode {
    return this._chargeMode;
  }
  public set chargeMode(value: ZappiChargeMode) {
    this._chargeMode = value;
  }
  private _lastOnState: ZappiChargeMode = ZappiChargeMode.Fast;
  public get lastOnState(): ZappiChargeMode {
    return this._lastOnState;
  }
  public set lastOnState(value: ZappiChargeMode) {
    this._lastOnState = value;
  }
  // What the flow triggers last reported. Null until it is known.
  private _lastCharging: boolean | null = null;
  private _lastChargeMode: ZappiChargeMode | null = null;
  private _lastBoostMode: ZappiBoostMode | null = null;
  private _chargeModeCommandedAt = 0;
  private _boostModeCommandedAt = 0;
  private _chargerStatus: ZappiStatus = ZappiStatus.EvDisconnected;
  public get chargerStatus(): ZappiStatus {
    return this._chargerStatus;
  }
  public set chargerStatus(value: ZappiStatus) {
    this._chargerStatus = value;
  }
  private _chargerLocked = false;
  public get chargerLocked(): boolean {
    return this._chargerLocked;
  }
  private _deviceState: ZappiDeviceState = ZappiDeviceState.Unknown;
  public get deviceState(): ZappiDeviceState {
    return this._deviceState;
  }
  private _lastChargerStatusText: ZappiStatusText | null = null;
  private _phaseSetting: ZappiPhaseSettingText | null = null;
  private _boostMode: ZappiBoostMode = ZappiBoostMode.Stop;
  public get boostMode(): ZappiBoostMode {
    return this._boostMode;
  }
  public set boostMode(value: ZappiBoostMode) {
    this._boostMode = value;
  }
  private _lastBoostState: ZappiBoostMode = ZappiBoostMode.Stop;
  public get lastBoostState(): ZappiBoostMode {
    return this._lastBoostState;
  }
  public set lastBoostState(value: ZappiBoostMode) {
    this._lastBoostState = value;
  }
  private _lastEvConnected = false;
  private _lastChargedTodayFetch: Date | null = null;
  private _ctPowers: number[] = [0, 0, 0, 0, 0, 0];
  private _ctTypes: string[] = ['None', 'None', 'None', 'None', 'None', 'None'];
  private _housePower = 0;
  private _boostManualKwh = 0;
  private _boostSmartKwh = 0;
  private _boostManualKwhRemaining = 0;
  private _boostSmartKwhRemaining = 0;
  private _boostSmartTime = '';
  private _chargingPower = 0;
  private _chargingVoltage = 0;
  private _chargingCurrent = 0;
  private _chargeAdded = 0;
  private _frequency = 0;
  private _minimumGreenLevel = 0;
  public get minimumGreenLevel() {
    return this._minimumGreenLevel;
  }
  public set minimumGreenLevel(value) {
    this._minimumGreenLevel = value;
  }
  private _settings!: ZappiSettings;
  private _powerCalculationModeSetToAuto!: boolean;

  private _lastEnergyCalculation: Date = new Date();
  private _lastChargingPower = 0;
  private _settingsTimeoutHandle!: NodeJS.Timeout;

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
   * Athom added an EV Charger class – migrate existing Zappi devices to the new class.
   */
  private async migrateClass(): Promise<void> {
    if (this.getClass() !== 'evcharger') {
      try {
        await this.setClass('evcharger');
        this.log(`Migrated device class to 'evcharger'`);
      } catch (err) {
        this.error(`Failed to set device class to 'evcharger':`, err);
      }
    }
  }

  /**
   * onInit is called when the device is initialized.
   */
   public async onInit(): Promise<void> {
    // migrate this device over to the 'evcharger' class if it's still the old one
    await this.migrateClass();


    // If energyConfig is not defined or requires an update, request the manifest definition and set the Energy object
    const energyConfig = this.getEnergy() ?? {};
    const driverManifestEnergyObj = this.driver?.manifest.energy;
    if (driverManifestEnergyObj && Object.keys(energyConfig).length !== Object.keys(driverManifestEnergyObj).length) {
      this.log('updating ENERGY object to', driverManifestEnergyObj);
      this.setEnergy(driverManifestEnergyObj).catch(this.error);
    }

    // Make sure capabilities are up to date.
    if (this.detectCapabilityChanges()) {
      await this.InitializeCapabilities().catch(this.error);
    }

    this._settings = this.getSettings();
    this._dataCallback = (data: ZappiData[]) => this.dataUpdated(data);
    (this.driver as ZappiDriver).registerDataUpdateCallback(this._dataCallback);
    this.deviceId = this.getData().id;
    this.myenergiClientId = this.getStoreValue('myenergiClientId');

    try {
      // Collect data.
      const zappi = await this.myenergiClient?.getStatusZappi(this.deviceId).catch(this.error);
      if (zappi) {
        this.calculateValues(zappi, true); // P=U*I -> I=P/U
        if (this._chargeMode !== ZappiChargeMode.Off) {
          this._lastOnState = this._chargeMode;
        }
      }
    } catch (error) {
      this.error(error);
    }

    if (this._settings && (!this._settings.siteName || !this._settings.hubSerial || !this._settings.zappiSerial)) {
      try {
        const { siteNameResult, zappiNameResult } = await (this.driver as ZappiDriver).getDeviceAndSiteName(this.myenergiClient as MyEnergi, this.deviceId);
        const hubSerial = Object.keys(siteNameResult)[0];
        const siteName = Object.values(siteNameResult)[0][0].val;
        const zappiSerial = zappiNameResult[0]?.key;
        await this.setSettings({
          siteName: siteName,
          hubSerial: hubSerial,
          zappiSerial: zappiSerial,
        } as ZappiSettings).catch(this.error);

      } catch (error) {
        this.error(error);
      }
    }

    // Set capabilities
    this.setCapabilityValues();
    this.log(`Status: ${this._chargerStatus}`);

    this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));
    this.registerCapabilityListener('evcharger_charging', this.onCapabilityOnoff.bind(this));
    this.registerCapabilityListener('charge_mode_selector', this.onCapabilityChargeMode.bind(this));
    this.registerCapabilityListener('set_minimum_green_level', this.onCapabilityGreenLevel.bind(this));
    this.registerCapabilityListener('zappi_phase_setting', this.onCapabilityPhaseSetting.bind(this));

    this.registerCapabilityListener('button.reset_meter', async () => {
      this.setCapabilityValue('meter_power', 0);
    });
    this.registerCapabilityListener('button.reload_capabilities', async () => {
      this.InitializeCapabilities();
    });

    this.log(`ZappiDevice ${this.deviceId} has been initialized`);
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
    for (const cap of (this.driver as ZappiDriver).capabilities) {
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
      if (!(this.driver as ZappiDriver).capabilities.includes(cap)) {
        this.log(`Zappi capability ${cap} was removed.`);
        result = true;
      }
    }
    for (const cap of (this.driver as ZappiDriver).capabilities) {
      if (!this.hasCapability(cap)) {
        this.log(`Zappi capability ${cap} was added.`);
        result = true;
      }
    }
    if (!result) {
      // The Homey app derives the default picker from the capability order,
      // so an order change must also trigger a rebuild.
      const driverCaps = (this.driver as ZappiDriver).capabilities;
      if (caps.some((cap, i) => cap !== driverCaps[i])) {
        this.log('Zappi capability order changed.');
        result = true;
      }
    }
    if (!result)
      this.log('No changes in capabilities.');
    return result;
  }

  private getRndInteger(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  /**
   * Set capability values from collected values.
   */
  private setCapabilityValues(): void {
    this.setCapabilityValue('onoff', this._chargeMode !== ZappiChargeMode.Off).catch(this.error);
    this.setCapabilityValue('charge_mode', `${this._chargeMode}`).catch(this.error);
    this.setCapabilityValue('charge_mode_txt', `${this.getChargeModeText(this._chargeMode)}`).catch(this.error);
    this.setCapabilityValue('charge_mode_selector', `${this._chargeMode}`).catch(this.error);
    this.setCapabilityValue('charger_status', `${this._chargerStatus}`).catch(this.error);
    this.setCapabilityValue('charger_status_txt', `${this.getChargerStatusText(this._chargerStatus, this._deviceState)}`).catch(this.error);
    this.setCapabilityValue('measure_power', this._chargingPower ? this._chargingPower : 0).catch(this.error);
    this.setCapabilityValue('measure_voltage', this._chargingVoltage ? this._chargingVoltage : 0).catch(this.error);
    this.setCapabilityValue('measure_current', this._chargingCurrent ? this._chargingCurrent : 0).catch(this.error);
    this.setCapabilityValue('charge_session_consumption', this._chargeAdded ? this._chargeAdded : 0).catch(this.error);
    this.setCapabilityValue('measure_frequency', this._frequency ? this._frequency : 0).catch(this.error);
    this.setCapabilityValue('minimum_green_level', this._minimumGreenLevel).catch(this.error);
    this.setCapabilityValue('set_minimum_green_level', this._minimumGreenLevel).catch(this.error);
    this.setCapabilityValue('zappi_boost_mode', `${this.getBoostModeText(this._boostMode)}`).catch(this.error);
    this.setCapabilityValue('zappi_boost_kwh', (this._boostMode === ZappiBoostMode.Manual ? this._boostManualKwh : (this._boostMode === ZappiBoostMode.Smart ? this._boostSmartKwh : 0))).catch(this.error);
    this.setCapabilityValue('zappi_boost_kwh_remaining', (this._boostMode === ZappiBoostMode.Manual ? this._boostManualKwhRemaining : (this._boostMode === ZappiBoostMode.Smart ? this._boostSmartKwhRemaining : 0))).catch(this.error);
    this.setCapabilityValue('zappi_boost_time', `${this._boostSmartTime}`).catch(this.error);
    this.setCapabilityValue('ev_connected', this._chargerStatus !== ZappiStatus.EvDisconnected).catch(this.error);
    this.setCapabilityValue('charger_locked', this._chargerLocked).catch(this.error);
    if (this._phaseSetting !== null) {
      this.setCapabilityValue('zappi_phase_setting', `${this._phaseSetting}`).catch(this.error);
    }
    this.setCapabilityValue('measure_power_house', this._housePower).catch(this.error);
    for (let i = 0; i < 6; i++) {
      this.setCapabilityValue(`ct${i + 1}_type`, this._ctTypes[i]).catch(this.error);
      this.setCapabilityValue(`measure_power_ct${i + 1}`, this._ctPowers[i]).catch(this.error);
    }
    const evChargerChargingState = this.getEvChargerChargingState();
    this.setCapabilityValue('evcharger_charging_state', evChargerChargingState).catch(this.error);
    this.setCapabilityValue('evcharger_charging', evChargerChargingState === 'plugged_in_charging').catch(this.error);

    const meter_power = calculateEnergy(this._lastEnergyCalculation, this._lastChargingPower, this._chargingPower, this.getCapabilityValue('meter_power'), (this.homey.app as MyEnergiApp).maxEnergyGapSeconds);
    this._lastChargingPower = this._chargingPower;
    this._lastEnergyCalculation = new Date();

    this.setCapabilityValue('meter_power', meter_power).catch(this.error);
  }

  /**
   * Convert a number to a two digit string.
   * @param n Number to be converted to a two digit representation.
   * @returns String containing the two digit representation of the provided number.
   */
  private format_two_digits(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private getBoostModeTime(value: string): string {
    value = value ? value : '0000';
    while (value.length < 4) {
      value = '0' + value;
    }
    return value.slice(0, 2) + ':' + value.slice(2);
  }


  /**
   * Takes a time string and tries to validate it and return valid representation of a boost time. Zappi only allows time devided in 15 minutes.
   * @param timeString Must be a string in the time format HHMM
   * @returns Valid boost time string
   */
  public getValidBoostTime(timeString: string): string {
    try {
      timeString = timeString.replace(/\D+/g, '');
      while (timeString.length < 4) {
        timeString = '0' + timeString;
      }
      timeString = timeString.substring(timeString.length - 4);
      const d = new Date();
      d.setHours(Number(timeString.substring(0, 2)), Number(timeString.substring(2, 4)), 0)
      d.setMilliseconds(Math.round(d.getMilliseconds() / 1000) * 1000);
      d.setSeconds(Math.round(d.getSeconds() / 60) * 60);
      d.setMinutes(Math.round(d.getMinutes() / 15) * 15);

      const hours = this.format_two_digits(d.getHours());
      const minutes = this.format_two_digits(d.getMinutes());

      return `${hours}${minutes}`;

    } catch (error) {
      this.error(error);
    }
    return '0000';
  }

  /**
   * Assign and calculate values from Zappi.
   */
  private async calculateValues(zappi: Zappi, initializing = false): Promise<void> {
    this._chargeMode = zappi.zmo;
    this._chargerStatus = zappi.pst as ZappiStatus;
    // Bit 0 of the lck bit field is "locked now"; the remaining bits are
    // lock settings (lock when plugged/unplugged, charge when locked).
    this._chargerLocked = ((zappi.lck ?? 0) & 1) === 1;
    this._deviceState = (zappi.sta !== undefined && zappi.sta !== null) ? zappi.sta as ZappiDeviceState : ZappiDeviceState.Unknown;
    this._phaseSetting = this.getPhaseSettingText(zappi.phaseSetting) ?? this._phaseSetting;
    this._chargingPower = 0;
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt1 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT1)) {
      this._chargingPower += zappi.ectp1 ? zappi.ectp1 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt2 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT2)) {
      this._chargingPower += zappi.ectp2 ? zappi.ectp2 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt3 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT3)) {
      this._chargingPower += zappi.ectp3 ? zappi.ectp3 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt4 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT4)) {
      this._chargingPower += zappi.ectp4 ? zappi.ectp4 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt5 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT5)) {
      this._chargingPower += zappi.ectp5 ? zappi.ectp5 : 0;
    }
    if ((this._settings.powerCalculationMode === 'automatic' && zappi.ectt6 === 'Internal Load')
      || (this._settings.powerCalculationMode === 'manual' && this._settings.includeCT6)) {
      this._chargingPower += zappi.ectp6 ? zappi.ectp6 : 0;
    }

    if (this._settings.showNegativeValues === false) {
      this._chargingPower = this._chargingPower > 0 ? this._chargingPower : 0;
    }

    this._ctPowers = [zappi.ectp1, zappi.ectp2, zappi.ectp3, zappi.ectp4, zappi.ectp5, zappi.ectp6].map(power => power ? power : 0);
    this._ctTypes = [zappi.ectt1, zappi.ectt2, zappi.ectt3, zappi.ectt4, zappi.ectt5, zappi.ectt6].map(type => type ? type : 'None');

    this._housePower = 0;
    if (this._settings.includeHouseCT1) this._housePower += this._ctPowers[0];
    if (this._settings.includeHouseCT2) this._housePower += this._ctPowers[1];
    if (this._settings.includeHouseCT3) this._housePower += this._ctPowers[2];
    if (this._settings.includeHouseCT4) this._housePower += this._ctPowers[3];
    if (this._settings.includeHouseCT5) this._housePower += this._ctPowers[4];
    if (this._settings.includeHouseCT6) this._housePower += this._ctPowers[5];
    if (this._settings.showNegativeValues === false) {
      this._housePower = this._housePower > 0 ? this._housePower : 0;
    }

    this._chargingVoltage = zappi.vol ? (zappi.vol / 10) : 0;
    this._chargeAdded = zappi.che ? zappi.che : 0;
    this._frequency = zappi.frq ? zappi.frq : 0;
    this._minimumGreenLevel = zappi.mgl ? zappi.mgl : 0;
    this._chargingCurrent = (this._chargingVoltage > 0) ? (this._chargingPower / this._chargingVoltage) : 0; // P=U*I -> I=P/U

    this._boostMode = (zappi.bsm === 1 && zappi.tbk ? ZappiBoostMode.Manual : (zappi.bss === 1 ? ZappiBoostMode.Smart : ZappiBoostMode.Stop));
    this._boostManualKwh = zappi.tbk ? zappi.tbk : 0;
    this._boostSmartKwh = zappi.sbk ? zappi.sbk : 0;
    this._boostManualKwhRemaining = (zappi.bsm === 1) ? zappi.tbk - zappi.che : 0;
    this._boostSmartKwhRemaining = (zappi.bss === 1) ? zappi.sbk - zappi.che : 0;
    this._boostSmartTime = (zappi.sbh ? this.format_two_digits(zappi.sbh) : '00') + ':' + (zappi.sbm ? this.format_two_digits(zappi.sbm) : '00');

    if (this._powerCalculationModeSetToAuto) {
      this._powerCalculationModeSetToAuto = false;
      const tmpSettings =
      {
        includeCT1: zappi.ectt1 === 'Internal Load',
        includeCT2: zappi.ectt2 === 'Internal Load',
        includeCT3: zappi.ectt3 === 'Internal Load',
        includeCT4: zappi.ectt4 === 'Internal Load',
        includeCT5: zappi.ectt5 === 'Internal Load',
        includeCT6: zappi.ectt6 === 'Internal Load',
      };

      // setSettings throws while onSettings is still pending (the settings
      // dialog that triggered auto mode awaits a cloud call), so retry on
      // the next data update instead of crashing.
      this.setSettings(tmpSettings).catch((error: unknown) => {
        this._powerCalculationModeSetToAuto = true;
        this.error(error);
      });
    }

    const evConnected = this._chargerStatus !== ZappiStatus.EvDisconnected;
    if (!initializing && evConnected !== this._lastEvConnected) {
      if (evConnected) {
        this.triggerEvConnectedFlow(evConnected);
      } else {
        this.triggerEvDisconnectedFlow(evConnected);
      }
    }
    this._lastEvConnected = evConnected;

    const chargerStatusText = this.getChargerStatusText(this._chargerStatus, this._deviceState);
    if (!initializing && this._lastChargerStatusText !== null && chargerStatusText !== this._lastChargerStatusText) {
      this.triggerChargerStatusFlow(chargerStatusText);
    }
    this._lastChargerStatusText = chargerStatusText;

    this.detectChanges(chargerStatusText, initializing);
  }

  /**
   * Run the flow triggers for changes seen in the data from myenergi, also the
   * ones made outside Homey: in the myenergi app, on the charger, by a
   * schedule or by the car.
   */
  private detectChanges(statusText: ZappiStatusText, initializing: boolean): void {
    const now = Date.now();
    if (now - this._chargeModeCommandedAt >= COMMAND_SETTLE_MS)
      this.updateChargeMode(this._chargeMode, !initializing && this._lastChargeMode !== null);
    if (now - this._boostModeCommandedAt >= COMMAND_SETTLE_MS)
      this.updateBoostMode(this._boostMode, !initializing && this._lastBoostMode !== null);
    // Same definition of charging as the "car is charging" condition.
    const charging = statusText === ZappiStatusText.Charging || statusText === ZappiStatusText.Boosting;
    this.updateCharging(charging, !initializing && this._lastCharging !== null);
  }

  /**
   * Remember whether the car is charging and trigger the started or stopped
   * flow when that changes.
   */
  private updateCharging(charging: boolean, trigger: boolean): void {
    if (charging === this._lastCharging)
      return;
    this._lastCharging = charging;
    if (!trigger)
      return;
    this.driver.ready().then(() => {
      if (charging) {
        (this.driver as ZappiDriver).triggerChargingStartedFlow(this, {}, {});
      } else {
        (this.driver as ZappiDriver).triggerChargingStoppedFlow(this, {}, {});
      }
    }).catch(this.error);
  }

  /**
   * Remember the charge mode and trigger the changed flow when it changes.
   */
  private updateChargeMode(chargeMode: ZappiChargeMode, trigger: boolean): void {
    if (chargeMode === this._lastChargeMode)
      return;
    this._lastChargeMode = chargeMode;
    if (!trigger)
      return;
    this.driver.ready().then(() => {
      (this.driver as ZappiDriver).triggerChargeModeFlow(this, {}, {});
    }).catch(this.error);
  }

  /**
   * Remember the boost mode and trigger the changed flow when it changes.
   */
  private updateBoostMode(boostMode: ZappiBoostMode, trigger: boolean): void {
    if (boostMode === this._lastBoostMode)
      return;
    this._lastBoostMode = boostMode;
    if (!trigger)
      return;
    this.driver.ready().then(() => {
      (this.driver as ZappiDriver).triggerBoostModeFlow(this, {}, {});
    }).catch(this.error);
  }

  /**
  * Trigger EV connected flows.
  * @param evConnected true if charging has started
  * @returns void
  */
  private async triggerEvConnectedFlow(evConnected: boolean): Promise<void> {
    const tokens = {}; //TODO Add tokens
    const state = {};
    if (evConnected === this._lastEvConnected) {
      return;
    }
    this._lastEvConnected = evConnected;

    this.driver.ready().then(() => {
      (this.driver as ZappiDriver).triggerEvConnectedFlow(this, tokens, state);
    });
  }

  /**
  * Trigger charger status changed flows.
  * @param statusText the new combined charger status
  * @returns void
  */
  private async triggerChargerStatusFlow(statusText: ZappiStatusText): Promise<void> {
    const tokens = { charger_status: `${statusText}` };
    const state = {};

    this.driver.ready().then(() => {
      (this.driver as ZappiDriver).triggerChargerStatusFlow(this, tokens, state);
    });
  }

  /**
  * Trigger EV connected flows.
  * @param evConnected true if charging has started
  * @returns void
  */
  private async triggerEvDisconnectedFlow(evConnected: boolean): Promise<void> {
    const tokens = {}; //TODO Add tokens
    const state = {};
    if (evConnected === this._lastEvConnected) {
      return;
    }
    this._lastEvConnected = evConnected;

    this.driver.ready().then(() => {
      (this.driver as ZappiDriver).triggerEvDisconnectedFlow(this, tokens, state);
    });
  }

  /**
   * Event handler for data updates.
   * @param data Zappi data
   */
  private async dataUpdated(data: ZappiData[]): Promise<void> {
    if (process.env.DEBUG === '1') this.log('Received data from driver.');
    if (!this.getAvailable())
      return;
    if (data) {
      data.forEach((zappi: ZappiData) => {
        if (zappi && zappi.sno === this.deviceId) {
          try {
            if (zappi.zmo !== ZappiChargeMode.Off) {
              this._lastOnState = zappi.zmo;
            }
            this.calculateValues(zappi);
            this.setCapabilityValues();
          } catch (error) {
            this.error(error);
          }
        }
      });
      this.updateChargedToday().catch(this.error);
    }
  }

  /**
   * Update the "Charged Today" value from myenergi historic data.
   * Sums the diverted and boosted energy since midnight in Homey's time
   * zone. Historic data lags a few minutes behind live data and is
   * cached by the server, so the value is refreshed at most every 15
   * minutes.
   */
  private async updateChargedToday(): Promise<void> {
    const now = new Date();
    if (this._lastChargedTodayFetch && (now.getTime() - this._lastChargedTodayFetch.getTime()) < 15 * 60 * 1000)
      return;
    this._lastChargedTodayFetch = now;
    try {
      const timeZone = this.homey.clock.getTimezone();
      const localNow = new Date(now.toLocaleString('en-US', { timeZone }));
      const today = localNow.toDateString();
      const msSinceLocalMidnight = ((localNow.getHours() * 60 + localNow.getMinutes()) * 60 + localNow.getSeconds()) * 1000;
      const utcStartOfLocalDay = new Date(now.getTime() - msSinceLocalMidnight);
      const noHours = Math.min(24, Math.ceil(msSinceLocalMidnight / 3600000) + 1);
      const records = await this.myenergiClient?.getDayHourHistory(
        `Z${this.deviceId}`,
        utcStartOfLocalDay.getUTCFullYear(),
        utcStartOfLocalDay.getUTCMonth() + 1,
        utcStartOfLocalDay.getUTCDate(),
        utcStartOfLocalDay.getUTCHours(),
        noHours);
      if (records && records.length > 0) {
        const joules = records.reduce((sum, record) =>
          sum + (record.h1d ?? 0) + (record.h1b ?? 0) + (record.h2d ?? 0) + (record.h2b ?? 0) + (record.h3d ?? 0) + (record.h3b ?? 0), 0);
        const chargedToday = joules / 3600000;
        await this.setCapabilityValue('charge_energy_today', Math.round(chargedToday * 100) / 100);
        await this.setStoreValue('chargedTodayDate', today);
      } else if (this.getStoreValue('chargedTodayDate') !== today) {
        // A failed request also gives no records, so a value from today is
        // kept. Only a value from an earlier day is cleared.
        await this.setCapabilityValue('charge_energy_today', 0);
      }
    } catch (error) {
      this.error(`Updating charged today failed:\n${error}`);
    }
  }

  /**
   * Send a charge mode to the Zappi. The device only remembers the mode once
   * myenergi has accepted it.
   * @param chargeMode @type ZappiChargeMode
   */
  private async sendChargeMode(chargeMode: ZappiChargeMode): Promise<void> {
    const result = await this.myenergiClient?.setZappiChargeMode(this.deviceId, chargeMode);
    if (!isCommandSuccessful(result)) {
      throw new Error(JSON.stringify(result));
    }
    this._chargeMode = chargeMode;
    if (chargeMode !== ZappiChargeMode.Off) {
      this._lastOnState = chargeMode;
    }
    this._chargeModeCommandedAt = Date.now();
    this.updateChargeMode(chargeMode, true);
  }

  /**
   * Turn Zappi on or off. On is last charge mode.
   * @param isOn true if charger is on
   */
  public async setChargerState(isOn: boolean): Promise<void> {
    try {
      await this.sendChargeMode(isOn ? this._lastOnState : ZappiChargeMode.Off);
    } catch (error) {
      this.error(`Switching the Zappi ${isOn ? 'on' : 'off'} failed:\n${error}`);
      throw new Error(`Switching the Zappi ${isOn ? 'on' : 'off'} failed.`, { cause: error });
    }
    this.log(`Zappi was switched ${isOn ? 'on' : 'off'}`);
  }

  /**
   * Unlock the charger so a charge session is allowed, the same as the
   * unlock in the myenergi app. The lock state itself is updated on the
   * next data refresh from the hub.
   */
  public async unlockCharger(): Promise<void> {
    try {
      const result = await this.myenergiClient?.unlockZappi(this.deviceId);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }
      this.log('Zappi was unlocked');
    } catch (error) {
      this.error(`Unlocking the Zappi failed:\n${error}`);
      throw new Error('Unlocking the Zappi failed.', { cause: error });
    }
  }

  /**
   * The myenergi account API client of this device's hub. Only available
   * when an account sign-in is set in the app settings.
   */
  private get accountClient(): MyEnergiAccount {
    const accountClient = (this.homey.app as MyEnergiApp).accountClients[this.myenergiClientId];
    if (!accountClient)
      throw new Error(ACCOUNT_REQUIRED_MESSAGE);
    return accountClient;
  }

  /**
   * The account API identifies a device by its account id, not by its
   * serial number.
   */
  private async getAccountDeviceId(): Promise<string> {
    const accountClient = this.accountClient;
    if (!this._accountDeviceId || this._accountDeviceIdClient !== accountClient) {
      const device = await accountClient.getDevice(`${this.deviceId}`);
      if (!device)
        throw new Error('This Zappi was not found on your myenergi account.');
      this._accountDeviceId = device.id;
      this._accountDeviceIdClient = accountClient;
    }
    return this._accountDeviceId;
  }

  /**
   * The vehicle profiles of the myenergi account.
   */
  public async getVehicles(): Promise<AccountVehicle[]> {
    return this.accountClient.getVehicles();
  }

  /**
   * Set a single charge: a one-off charge where myenergi picks the cheapest
   * times in the window from the tariff on the account. Replaces the single
   * charge set from Homey earlier and keeps the ones made in the myenergi app.
   * @param kWh Energy to add
   * @param vehicleId Vehicle profile id
   * @param day 'today' or 'tomorrow'
   * @param fromTime Start of the window (HH:MM)
   * @param toTime End of the window (HH:MM)
   */
  public async setSingleCharge(kWh: number, vehicleId: string, day: string, fromTime: string, toTime: string): Promise<void> {
    try {
      const date = new Date(Date.now() + (day === 'tomorrow' ? 24 * 60 * 60 * 1000 : 0));
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone: this.homey.clock.getTimezone(), day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(date);
      const part = (type: string) => parts.find(p => p.type === type)?.value;
      await this.accountClient.setZappiSingleCharge(await this.getAccountDeviceId(), {
        name: SINGLE_CHARGE_NAME,
        vehicleId,
        kWh,
        date: `${part('day')}-${part('month')}-${part('year')}`,
        fromTime,
        toTime,
      });
      this.log(`Single charge set: ${kWh} kWh ${day} between ${fromTime} and ${toTime}`);
    } catch (error) {
      this.error(`Setting the single charge failed:\n${error}`);
      throw new Error(this.getSingleChargeErrorMessage(error, 'Setting the single charge failed.'), { cause: error });
    }
  }

  /**
   * Remove the single charge set from Homey.
   */
  public async removeSingleCharge(): Promise<void> {
    try {
      await this.accountClient.removeZappiSingleCharges(await this.getAccountDeviceId(), SINGLE_CHARGE_NAME);
      this.log('Single charge removed');
    } catch (error) {
      this.error(`Removing the single charge failed:\n${error}`);
      throw new Error(this.getSingleChargeErrorMessage(error, 'Removing the single charge failed.'), { cause: error });
    }
  }

  private getSingleChargeErrorMessage(error: unknown, fallback: string): string {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('does not support charge schedules'))
      return 'This Zappi does not support single charges.';
    return message ? `${fallback} ${message}` : fallback;
  }

  /**
   * Set Zappi minimum green level.
   * @param value Percentage generated power
   */
  public async setMinimumGreenLevel(value: number): Promise<void> {
    try {
      const result = await this.myenergiClient?.setZappiGreenLevel(this.deviceId, value);
      if (result.mgl !== value) {
        throw new Error(JSON.stringify(result));
      }
      this.setCapabilityValue('minimum_green_level', value).catch(this.error);
      this.setCapabilityValue('set_minimum_green_level', value).catch(this.error);
      this._minimumGreenLevel = value;
    } catch (error) {
      this.error(`Setting minimum green level to ${value} failed:\n${error}`);
      throw new Error('Setting the minimum green level failed.', { cause: error });
    }
  }

  /**
   * Set the Zappi phase setting (single phase, three phase or auto).
   * Requires a three phase Zappi with firmware that supports phase switching.
   * @param phaseSettingText @type ZappiPhaseSettingText
   */
  public async setPhaseSetting(phaseSettingText: ZappiPhaseSettingText): Promise<void> {
    const phaseSetting = this.getPhaseSetting(phaseSettingText);
    let serverReason = '';
    try {
      const result = await this.myenergiClient?.setZappiPhaseSetting(this.deviceId, phaseSetting);
      if (!isCommandSuccessful(result)) {
        // Failed requests may carry the server's reason, e.g. "Only Zappi 2 supported"
        if (typeof result?.body === 'string' && result.body.length > 0) {
          serverReason = result.body;
        }
        throw new Error(serverReason || JSON.stringify(result));
      }
      this._phaseSetting = phaseSettingText;
      this.setCapabilityValue('zappi_phase_setting', `${phaseSettingText}`).catch(this.error);
      this.log(`Zappi phase setting changed to ${phaseSettingText}`);
    } catch (error) {
      this.error(`Setting the Zappi phase setting to ${phaseSettingText} failed:\n${error}`);
      throw new Error(`Setting the phase setting failed${serverReason ? ` (${serverReason})` : ''}. Please check that your Zappi supports phase switching.`, { cause: error });
    }
  }

  /**
   * Convert the phaseSetting status field ("1", "3" or "auto") to the capability text value.
   */
  private getPhaseSettingText(value?: string | number): ZappiPhaseSettingText | null {
    // Some firmware versions report the field as a number instead of a
    // string, so normalize before comparing.
    const normalized = (value === undefined || value === null) ? '' : `${value}`.trim().toLowerCase();
    if (normalized === '1')
      return ZappiPhaseSettingText.SinglePhase;
    else if (normalized === '3')
      return ZappiPhaseSettingText.ThreePhase;
    else if (normalized === 'auto')
      return ZappiPhaseSettingText.Auto;
    return null;
  }

  /**
   * Convert the capability text value to the API phase setting.
   */
  private getPhaseSetting(value: ZappiPhaseSettingText | string): ZappiPhaseSetting {
    if (value == ZappiPhaseSettingText.SinglePhase)
      return ZappiPhaseSetting.SinglePhase;
    else if (value == ZappiPhaseSettingText.ThreePhase)
      return ZappiPhaseSetting.ThreePhase;
    else if (value == ZappiPhaseSettingText.Auto)
      return ZappiPhaseSetting.Auto;
    else
      throw new Error(`Invalid phase setting ${value}`);
  }

  /**
   * Set Zappi charge mode.
   * @param chargeMode @type ZappiChargeMode
   */
  public async setChargeMode(chargeMode: ZappiChargeMode): Promise<void> {
    try {
      await this.sendChargeMode(chargeMode);
    } catch (error) {
      this.error(`Switching the Zappi charge mode ${this.getChargeModeText(chargeMode)} failed:\n${error}`);
      throw new Error('Setting the charge mode failed.', { cause: error });
    }
    this.setCapabilityValue('onoff', chargeMode !== ZappiChargeMode.Off).catch(this.error);
    this.setCapabilityValue('charge_mode', `${chargeMode}`).catch(this.error);
    this.setCapabilityValue('charge_mode_selector', `${chargeMode}`).catch(this.error);
    this.setCapabilityValue('charge_mode_txt', `${this.getChargeModeText(chargeMode)}`).catch(this.error);
    this.log(`Zappi changed charge mode ${this.getChargeModeText(chargeMode)}`);
  }

  /**
   * Set Zappi Boost mode.
   * @param boostMode @type ZappiBoostMode
   * @param kWh Number of kWh to boost
   * @param completeTime Time to complete
   */
  public async setBoostMode(boostMode: ZappiBoostMode, kWh?: number, completeTime?: string): Promise<void> {
    try {
      const result = await this.myenergiClient?.setZappiBoostMode(this.deviceId, boostMode, kWh, completeTime);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }

      this._boostMode = boostMode;
      this._lastBoostState = boostMode;
      this.setCapabilityValue('zappi_boost_mode', `${this.getBoostModeText(boostMode)}`).catch(this.error);
      this.setCapabilityValue('zappi_boost_kwh', kWh ? kWh : 0).catch(this.error);
      this.setCapabilityValue('zappi_boost_time', `${this.getBoostModeTime(completeTime ? completeTime : '0000')}`).catch(this.error);
      this._boostModeCommandedAt = Date.now();
      this.updateBoostMode(boostMode, true);
      this.log(`Zappi changed boost mode ${this.getBoostModeText(boostMode)}`);
    } catch (error) {
      this.error(`Switching the Zappi boost mode ${(this.getBoostModeText(boostMode))} failed:\n${error}`);
      throw new Error('Setting the boost mode failed.', { cause: error });
    }
  }

  /**
   * Event handler for charge mode capability listener
   * @param value Charge mode
   * @param opts Options
   */
  private async onCapabilityChargeMode(value: ZappiChargeMode | string, opts: unknown): Promise<void> {
    this.log(`Charge Mode: ${value} - ${opts}`);
    // Homey delivers enum capability values as strings ('1'..'4'), so
    // normalize before comparing with the numeric ZappiChargeMode values.
    // Comparing the raw string made Off ('4' !== 4) behave as "on", which
    // re-sent the last active mode instead of stopping the charger.
    const chargeMode = Number(value) as ZappiChargeMode;
    const isOn = chargeMode !== ZappiChargeMode.Off;
    try {
      await this.sendChargeMode(chargeMode);
    } catch (error) {
      this.error(`Switching the Zappi charge mode ${value} failed:\n${error}`);
      throw new Error('Setting the charge mode failed.', { cause: error });
    }
    this.setCapabilityValue('onoff', isOn).catch(this.error);
    this.setCapabilityValue('charge_mode', `${chargeMode}`).catch(this.error);
    this.setCapabilityValue('charge_mode_txt', `${this.getChargeModeText(chargeMode)}`).catch(this.error);
  }

  /**
   * Event handler for onoff capability listener
   * @param value On or off
   * @param opts Options
   */
  private async onCapabilityOnoff(value: boolean, opts: unknown): Promise<void> {
    this.log(`onoff: ${value} - ${opts}`);
    await this.setChargerState(value);
    this.setCapabilityValue('charge_mode', `${this._chargeMode}`).catch(this.error);
    this.setCapabilityValue('charge_mode_txt', `${this.getChargeModeText(this._chargeMode)}`).catch(this.error);
    this.setCapabilityValue('charge_mode_selector', `${this._chargeMode}`).catch(this.error);
  }

  /**
   * Event handler for onoff capability listener
   * @param value On or off
   * @param opts Options
   */
  private async onCapabilityGreenLevel(value: number, opts: unknown): Promise<void> {
    this.log(`Minimum Green Level: ${value} - ${opts}`);
    await this.setMinimumGreenLevel(value);
  }

  /**
   * Event handler for phase setting capability listener
   * @param value Phase setting (AUTO, SINGLE_PHASE or THREE_PHASE)
   * @param opts Options
   */
  private async onCapabilityPhaseSetting(value: ZappiPhaseSettingText, opts: unknown): Promise<void> {
    this.log(`Phase Setting: ${value} - ${opts}`);
    await this.setPhaseSetting(value);
  }

  public getChargeMode(value: ZappiChargeModeText): ZappiChargeMode {
    if (value == ZappiChargeModeText.Fast)
      return ZappiChargeMode.Fast;
    else if (value == ZappiChargeModeText.Eco)
      return ZappiChargeMode.Eco;
    else if (value == ZappiChargeModeText.EcoPlus)
      return ZappiChargeMode.EcoPlus;
    else if (value == ZappiChargeModeText.Off)
      return ZappiChargeMode.Off;
    else
      throw new Error(`Invalid charge mode text ${value}`);
  }

  private getChargeModeText(value: ZappiChargeMode): ZappiChargeModeText {
    if (value == ZappiChargeMode.Fast)
      return ZappiChargeModeText.Fast;
    else if (value == ZappiChargeMode.Eco)
      return ZappiChargeModeText.Eco;
    else if (value == ZappiChargeMode.EcoPlus)
      return ZappiChargeModeText.EcoPlus;
    else if (value == ZappiChargeMode.Off)
      return ZappiChargeModeText.Off;
    else
      throw new Error(`Invalid charge mode ${value}`);
  }

  public getBoostMode(value: ZappiBoostModeText): ZappiBoostMode {
    if (value == ZappiBoostModeText.Manual)
      return ZappiBoostMode.Manual;
    else if (value == ZappiBoostModeText.Smart)
      return ZappiBoostMode.Smart;
    else if (value == ZappiBoostModeText.Stop)
      return ZappiBoostMode.Stop;
    else
      throw new Error(`Invalid boost mode text ${value}`);
  }

  public getBoostModeText(value: ZappiBoostMode): ZappiBoostModeText {
    if (value == ZappiBoostMode.Manual)
      return ZappiBoostModeText.Manual;
    else if (value == ZappiBoostMode.Smart)
      return ZappiBoostModeText.Smart;
    else if (value == ZappiBoostMode.Stop)
      return ZappiBoostModeText.Stop;
    else
      throw new Error(`Invalid boost mode ${value}`);
  }

  /**
   * Map the combined charger status to the Homey system
   * evcharger_charging_state capability, which drives the EV charger
   * visualization in the Homey Energy view.
   */
  private getEvChargerChargingState(): string {
    switch (this.getChargerStatusText(this._chargerStatus, this._deviceState)) {
      case ZappiStatusText.EvDisconnected:
        return 'plugged_out';
      case ZappiStatusText.Charging:
      case ZappiStatusText.Boosting:
        return 'plugged_in_charging';
      case ZappiStatusText.Paused:
        return 'plugged_in_paused';
      default:
        // Connected, waiting, ready to charge, charge complete or fault
        return 'plugged_in';
    }
  }

  /**
   * Combine the pilot state (pst) with the device state (sta) to provide a
   * more accurate charger status such as Paused, Boosting or Charge Complete.
   * The device state only refines the status while an EV is connected.
   */
  public getChargerStatusText(value: ZappiStatus, state: ZappiDeviceState = ZappiDeviceState.Unknown): ZappiStatusText {
    if (value == ZappiStatus.EvDisconnected)
      return ZappiStatusText.EvDisconnected;
    if (value == ZappiStatus.Fault)
      return ZappiStatusText.Fault;

    switch (state) {
      case ZappiDeviceState.Boosting:
        return ZappiStatusText.Boosting;
      case ZappiDeviceState.Complete:
        return ZappiStatusText.ChargeComplete;
      case ZappiDeviceState.WaitingForExport:
      case ZappiDeviceState.DSR:
        return ZappiStatusText.Paused;
      case ZappiDeviceState.Diverting:
        return ZappiStatusText.Charging;
    }

    if (value == ZappiStatus.Charging)
      return ZappiStatusText.Charging;
    else if (value == ZappiStatus.EvConnected)
      return ZappiStatusText.EvConnected;
    else if (value == ZappiStatus.EvReadyToCharge)
      return ZappiStatusText.EvReadyToCharge;
    else if (value == ZappiStatus.WaitingForEv)
      return ZappiStatusText.WaitingForEv;
    else
      throw new Error(`Invalid charger status ${value}`);
  }

  /**
    * onAdded is called when the user adds the device, called just after pairing.
    */
  public async onAdded(): Promise<void> {
    this.log('ZappiDevice has been added');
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
    oldSettings: ZappiSettings;
    newSettings: ZappiSettings;
    changedKeys: string[];
  }): Promise<string | void> {
    this.log(`ZappiDevice old settings: ${oldSettings}`);
    this.log(`ZappiDevice settings where changed: ${changedKeys}`);
    if (changedKeys.includes('showNegativeValues')) {
      this._settings.showNegativeValues = newSettings.showNegativeValues;
    }
    if (changedKeys.includes('includeHouseCT1')) {
      this._settings.includeHouseCT1 = newSettings.includeHouseCT1;
    }
    if (changedKeys.includes('includeHouseCT2')) {
      this._settings.includeHouseCT2 = newSettings.includeHouseCT2;
    }
    if (changedKeys.includes('includeHouseCT3')) {
      this._settings.includeHouseCT3 = newSettings.includeHouseCT3;
    }
    if (changedKeys.includes('includeHouseCT4')) {
      this._settings.includeHouseCT4 = newSettings.includeHouseCT4;
    }
    if (changedKeys.includes('includeHouseCT5')) {
      this._settings.includeHouseCT5 = newSettings.includeHouseCT5;
    }
    if (changedKeys.includes('includeHouseCT6')) {
      this._settings.includeHouseCT6 = newSettings.includeHouseCT6;
    }
    if (changedKeys.includes('powerCalculationMode')) {
      this._settings.powerCalculationMode = newSettings.powerCalculationMode;
      if (newSettings.powerCalculationMode === "automatic") {
        this._powerCalculationModeSetToAuto = true;
        const zappi = await this.myenergiClient?.getStatusZappi(this.deviceId).catch(this.error);
        if (zappi) {
          this.log(zappi);
          this._settings.includeCT1 = zappi.ectt1 === 'Internal Load';
          this._settings.includeCT2 = zappi.ectt2 === 'Internal Load';
          this._settings.includeCT3 = zappi.ectt3 === 'Internal Load';
          this._settings.includeCT4 = zappi.ectt4 === 'Internal Load';
          this._settings.includeCT5 = zappi.ectt5 === 'Internal Load';
          this._settings.includeCT6 = zappi.ectt6 === 'Internal Load';
        }
      }
    }
    if (newSettings.powerCalculationMode === "manual") {
      // The checkboxes can change while the mode stays manual.
      this._powerCalculationModeSetToAuto = false;
      this._settings.includeCT1 = newSettings.includeCT1;
      this._settings.includeCT2 = newSettings.includeCT2;
      this._settings.includeCT3 = newSettings.includeCT3;
      this._settings.includeCT4 = newSettings.includeCT4;
      this._settings.includeCT5 = newSettings.includeCT5;
      this._settings.includeCT6 = newSettings.includeCT6;
    }
    if (changedKeys.includes('totalEnergyOffset')) {
      const prevEnergy: number = this.getCapabilityValue('meter_power');
      this.setCapabilityValue('meter_power', prevEnergy + (newSettings.totalEnergyOffset ? newSettings.totalEnergyOffset : 0));
      this._settings.totalEnergyOffset = 0;
      // Reset the total energy offset after one second
      this._settingsTimeoutHandle = setTimeout(() => {
        this.setSettings({ totalEnergyOffset: 0 }).catch(this.error);
        clearTimeout(this._settingsTimeoutHandle);
      }, 1000);
    }
    if (changedKeys.includes('siteName')) {
      this._settings.siteName = newSettings.siteName;
      await this.myenergiClient?.setAppKey("siteName", newSettings.siteName as string).catch(this.error);
    }
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  public async onRenamed(name: string): Promise<void> {
    const result = await this.myenergiClient?.setAppKey(`Z${this.deviceId}`, name).catch(this.error) as KeyValue[];
    if (result && result.length && result[0].val === name)
      this.log(`ZappiDevice was renamed to ${name}`);
    else
      this.error(`Failed to rename ZappiDevice to ${name} at myenergi`);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  public async onDeleted(): Promise<void> {
    if (this._dataCallback)
      (this.driver as ZappiDriver).removeDataUpdateCallback(this._dataCallback);
    this.log('ZappiDevice has been deleted');
  }

}

module.exports = ZappiDevice;
