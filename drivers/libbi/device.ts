import { MyEnergiDevice } from '../../services/MyEnergiDevice';
import { Libbi, LibbiMode, MyEnergiAccount } from 'myenergi-api';
import { MyEnergiApp } from '../../app';
import { calculateDirectionalEnergy, calculateEnergy, COMMAND_SETTLE_MS, getTariffBands, TariffInputError, isCommandSuccessful } from '../../tools';
import { LibbiDriver } from './driver';
import { LibbiData } from './LibbiData';
import { LibbiModeText } from './LibbiModeText';

/**
 * Known Libbi state codes. Codes not in this map (mostly fault codes)
 * are shown as "Code <n>".
 */
const LIBBI_STATES: { [key: number]: string } = {
  0: 'Off',
  1: 'On',
  2: 'Battery Full',
  4: 'Idle',
  5: 'Charging',
  6: 'Discharging',
  7: 'Duration Charging',
  8: 'Duration Drain',
  11: 'Stopped',
  12: 'Target Charge',
  51: 'Boosting',
  53: 'Boosting',
  55: 'Boosting',
  101: 'Battery Empty',
  102: 'Battery Full',
  104: 'Full',
  151: 'Fault',
  234: 'Calibration Charge',
  251: 'Firmware Upgrade',
  252: 'Firmware Upgrade',
  253: 'BMS Upgrading',
};

const CHARGING_STATES = [5, 7, 12, 51, 53, 55, 234];
const DISCHARGING_STATES = [6, 8];

// The charge from grid setup rarely changes, and comes from a separate API.
const CHARGE_SETUP_REFRESH_INTERVAL = 5 * 60 * 1000;

// Modes the Libbi reports, with their number in the myenergi API. Whether they can
// be set is unknown. Only the flow card sends them, to find out.
const EXPERIMENTAL_MODES: { [mode: string]: number } = {
  [LibbiModeText.Capture]: 2,
  [LibbiModeText.Match]: 3,
  [LibbiModeText.Charge]: 4,
};

export class LibbiDevice extends MyEnergiDevice {

  protected readonly deviceType = 'libbi';
  private _isSolar = false;
  private _stateOfCharge = 0;
  private _state = 0;
  private _mode: LibbiModeText = LibbiModeText.Normal;
  private _batteryPower = 0;
  private _generatedPower = 0;
  private _voltage = 0;
  private _frequency = 0;
  private _sessionEnergy = 0;

  private _lastPowerMeasurement = 0;
  private _lastEnergyCalculation: Date = new Date();
  private _lastChargeSetupRefresh = 0;
  private _modeCommandedAt = 0;
  private _syncingAccountCapabilities = false;
  // Null until the hub has answered.
  private _lastStatusText: string | null = null;

  public get mode(): LibbiModeText {
    return this._mode;
  }

  /**
   * Give an error until the hub has answered. The values are only defaults then,
   * and a flow condition would answer from them.
   */
  public requireStatus(): void {
    if (this._lastStatusText === null)
      throw new Error(this.homey.__('errors.noStatusYet'));
  }

  /**
   * onInit is called when the device is initialized.
   */
  public async onInit(): Promise<void> {
    this._isSolar = this.getData().type === 'solar';

    // The solar device pairs with the driver's battery class and switches
    // itself over on first init. Homey Energy does not allow one device to
    // be both a home battery and a solar producer.
    if (this._isSolar && this.getClass() !== 'solarpanel') {
      await this.setClass('solarpanel').catch(this.logError);
      await this.setEnergy({}).catch(this.logError);
    }

    this.identify();

    // Make sure capabilities are up to date.
    await this.updateCapabilities();
    await this.syncAccountCapabilities().catch(this.logError);

    try {
      const libbi = await this.readStatus<Libbi>();
      if (libbi) {
        this.calculateValues(libbi);
        this.setCapabilityValues();
      }
    } catch (error) {
      this.logError(error);
    }
    this.startDataUpdates();

    if (this._isSolar) {
      this.registerCapabilityListener('button.reset_meter', async () => {
        this.setCapabilityValue('meter_power', 0).catch(this.logError);
      });
    } else {
      this.registerCapabilityListener('libbi_mode_selector', this.onCapabilityMode.bind(this));
      this.registerCapabilityListener('button.reset_meter', async () => {
        this.setCapabilityValue('meter_power.charged', 0).catch(this.logError);
        this.setCapabilityValue('meter_power.discharged', 0).catch(this.logError);
      });
      if (this.hasCapability('libbi_charge_from_grid')) {
        this.registerCapabilityListener('libbi_charge_from_grid', this.setChargeFromGrid.bind(this));
        this.refreshChargeSetup().catch(this.logError);
      }
    }
    this.registerCapabilityListener('button.reload_capabilities', async () => {
      this.reloadCapabilities().catch(this.logError);
    });

    this.log(`LibbiDevice ${this.deviceId}${this._isSolar ? ' (solar)' : ''} has been initialized`);
  }

  /**
   * The capability set this device should have, depending on whether it is
   * the battery or the solar generation device of the Libbi.
   */
  protected driverCapabilities(): string[] {
    const driver = this.driver as LibbiDriver;
    if (this._isSolar)
      return driver.solarCapabilities;
    return this.accountClient ? [...driver.capabilities, ...driver.accountCapabilities] : driver.capabilities;
  }

  protected capabilitySyncOptions() {
    // The account capabilities are handled by syncAccountCapabilities.
    return { ignored: (this.driver as LibbiDriver).accountCapabilities };
  }

  /**
   * The myenergi account API client of this device's hub. Only available
   * when an account email and password are set in the app settings.
   */
  private get accountClient(): MyEnergiAccount | undefined {
    return (this.homey.app as MyEnergiApp).accountClients[this.myenergiClientId];
  }

  /**
   * Add or remove the charge from grid capabilities when the account
   * credentials are added to or removed from the app settings.
   */
  private async syncAccountCapabilities(): Promise<void> {
    if (this._isSolar || this._syncingAccountCapabilities)
      return;
    // A hub that is missing from the settings says nothing about the account,
    // and removing the capabilities would break the flows that use them.
    if (!(this.homey.app as MyEnergiApp).clients[this.myenergiClientId])
      return;
    const enabled = !!this.accountClient;
    const accountCapabilities = (this.driver as LibbiDriver).accountCapabilities;
    if (accountCapabilities.every(cap => this.hasCapability(cap) === enabled))
      return;
    this._syncingAccountCapabilities = true;
    try {
      for (const cap of accountCapabilities) {
        if (enabled && !this.hasCapability(cap)) {
          await this.addCapability(cap);
          this.log(`*** ${cap} - Added`);
        } else if (!enabled && this.hasCapability(cap)) {
          await this.removeCapability(cap);
          this.log(`*** ${cap} - Removed`);
        }
      }
      if (enabled) {
        this.registerCapabilityListener('libbi_charge_from_grid', this.setChargeFromGrid.bind(this));
        this._lastChargeSetupRefresh = 0;
      }
    } finally {
      this._syncingAccountCapabilities = false;
    }
  }

  /**
   * Read the charge from grid setting and charge target from the
   * myenergi account API.
   */
  private async refreshChargeSetup(): Promise<void> {
    const accountClient = this.accountClient;
    if (!accountClient || !this.hasCapability('libbi_charge_from_grid'))
      return;
    this._lastChargeSetupRefresh = Date.now();
    const setup = await accountClient.getLibbiChargeSetup(`${this.deviceId}`);
    this.updateCapability('libbi_charge_from_grid', !!setup.chargeFromGrid).catch(this.logError);
    this.updateCapability('libbi_charge_target', (setup.energyTarget || 0) / 1000).catch(this.logError);
  }

  private calculateValues(libbi: Libbi) {
    this._stateOfCharge = libbi.soc ? libbi.soc : 0;
    this._state = libbi.sta ? libbi.sta : 0;
    // Shortly after a command, the status can still have the old mode.
    if (Date.now() - this._modeCommandedAt >= COMMAND_SETTLE_MS)
      this._mode = this.getModeText(libbi.lmo);
    // The div field is the live battery power: positive while charging,
    // negative while discharging — the same convention Homey Energy
    // expects from a home battery's measure_power.
    this._batteryPower = libbi.div ? libbi.div : 0;
    this._generatedPower = libbi.gen ? libbi.gen : 0;
    this._voltage = libbi.vol ? (libbi.vol / 10) : 0;
    this._frequency = libbi.frq ? libbi.frq : 0;
    this._sessionEnergy = libbi.che ? libbi.che : 0;
  }

  private setCapabilityValues() {
    if (this._isSolar) {
      this.setSolarCapabilityValues();
      return;
    }
    this.updateCapability('measure_battery', this._stateOfCharge).catch(this.logError);
    this.updateCapability('battery_charging_state', this.getBatteryChargingState()).catch(this.logError);
    this.updateCapability('libbi_mode_selector', `${this._mode}`).catch(this.logError);
    const statusText = this.getStateText();
    this.updateCapability('libbi_status', statusText).catch(this.logError);
    if (this._lastStatusText !== null && statusText !== this._lastStatusText)
      this.triggerStatusFlow(statusText);
    this._lastStatusText = statusText;
    this.updateCapability('measure_power', this._batteryPower).catch(this.logError);
    this.updateCapability('measure_power_generated', this._generatedPower).catch(this.logError);
    this.updateCapability('measure_voltage', this._voltage).catch(this.logError);
    this.updateCapability('measure_frequency', this._frequency).catch(this.logError);
    this.updateCapability('charge_session_consumption', this._sessionEnergy).catch(this.logError);

    // Accumulate charged/discharged energy for the Homey Energy tab.
    if (this.hasCapability('meter_power.charged') && this.hasCapability('meter_power.discharged')) {
      // Positive power charges the battery. An interval where the battery
      // changes direction is split between the two meters.
      const { imported, exported } = calculateDirectionalEnergy(this._lastEnergyCalculation, this._lastPowerMeasurement, this._batteryPower, this.maxEnergyGapSeconds);
      this.updateCapability('meter_power.charged', (this.getCapabilityValue('meter_power.charged') || 0) + imported).catch(this.logError);
      this.updateCapability('meter_power.discharged', (this.getCapabilityValue('meter_power.discharged') || 0) + exported).catch(this.logError);
    }
    this._lastPowerMeasurement = this._batteryPower;
    this._lastEnergyCalculation = new Date();
  }

  private setSolarCapabilityValues() {
    this.updateCapability('measure_power', this._generatedPower).catch(this.logError);

    // Accumulate generated energy. The inverter can draw a little power at
    // night (slightly negative gen), which must not decrease the meter.
    const generatedPower = Math.max(0, this._generatedPower);
    const lastGeneratedPower = Math.max(0, this._lastPowerMeasurement);
    const meterPower = calculateEnergy(this._lastEnergyCalculation, lastGeneratedPower, generatedPower, this.getCapabilityValue('meter_power') || 0, this.maxEnergyGapSeconds);
    this.updateCapability('meter_power', meterPower).catch(this.logError);

    this._lastPowerMeasurement = this._generatedPower;
    this._lastEnergyCalculation = new Date();
  }

  private triggerStatusFlow(statusText: string): void {
    this.driver.ready().then(() => {
      (this.driver as LibbiDriver).triggerStatusFlow(this, statusText);
    }).catch(this.logError);
  }

  private getBatteryChargingState(): string {
    if (CHARGING_STATES.includes(this._state))
      return 'charging';
    if (DISCHARGING_STATES.includes(this._state))
      return 'discharging';
    return 'idle';
  }

  private getStateText(): string {
    return LIBBI_STATES[this._state] ?? `Code ${this._state}`;
  }

  /**
   * The lmo status field has been observed both as a mode name
   * ("BALANCE", "STOP", "DRAIN", ...) and as a number. Normalize both.
   */
  private getModeText(lmo: string | number | undefined): LibbiModeText {
    switch (`${lmo ?? ''}`.toUpperCase()) {
      case '0':
      case 'STOP':
      case 'STOPPED':
        return LibbiModeText.Stop;
      case '2':
      case 'CAPTURE':
        return LibbiModeText.Capture;
      case '3':
      case 'MATCH':
        return LibbiModeText.Match;
      case '4':
      case 'CHARGE':
        return LibbiModeText.Charge;
      case '5':
      case 'DRAIN':
      case 'EXPORT':
        return LibbiModeText.Export;
      default:
        // '1' / 'BALANCE' / unknown
        return LibbiModeText.Normal;
    }
  }

  /**
   * Set the Libbi operating mode. Only Normal, Stopped and Export are known
   * to work through the myenergi API.
   * @param modeText @type LibbiModeText
   * @param allowExperimental Also send the modes that may not work
   */
  public async setMode(modeText: LibbiModeText | string, allowExperimental = false): Promise<void> {
    const experimentalMode = allowExperimental ? EXPERIMENTAL_MODES[modeText] : undefined;
    let mode: LibbiMode;
    switch (modeText) {
      case LibbiModeText.Normal:
        mode = LibbiMode.Normal;
        break;
      case LibbiModeText.Stop:
        mode = LibbiMode.Stop;
        break;
      case LibbiModeText.Export:
        mode = LibbiMode.Export;
        break;
      default:
        if (experimentalMode !== undefined) {
          mode = experimentalMode;
          break;
        }
        throw new Error(this.homey.__('errors.libbiModeUnsupported', { mode: modeText }));
    }
    try {
      const result = await this.myenergiClient?.setLibbiMode(this.deviceId, mode);
      if (!isCommandSuccessful(result)) {
        throw new Error(JSON.stringify(result));
      }
      if (experimentalMode !== undefined) {
        // An accepted command can still be ignored, so only show what the Libbi reports.
        this.log(`Libbi mode ${modeText} sent`);
        return;
      }
      this._mode = modeText as LibbiModeText;
      this._modeCommandedAt = Date.now();
      this.setCapabilityValue('libbi_mode_selector', `${modeText}`).catch(this.logError);
      this.log(`Libbi mode changed to ${modeText}`);
    } catch (error) {
      this.logError(`Setting the Libbi mode to ${modeText} failed:\n${error}`);
      throw new Error(this.homey.__('errors.libbiModeFailed'), { cause: error });
    }
  }

  /**
   * Allow or disallow the Libbi to charge from the grid. The Libbi only
   * charges during the cheap periods of the tariff set in the myenergi app.
   * @param enabled Charge from grid on or off
   */
  public async setChargeFromGrid(enabled: boolean): Promise<void> {
    const accountClient = this.accountClient;
    if (!accountClient)
      throw new Error(this.homey.__('errors.libbiAccountRequired'));
    try {
      await accountClient.setLibbiChargeFromGrid(`${this.deviceId}`, enabled);
      this.setCapabilityValue('libbi_charge_from_grid', enabled).catch(this.logError);
      this.log(`Libbi charge from grid changed to ${enabled}`);
    } catch (error) {
      this.logError(`Setting Libbi charge from grid to ${enabled} failed:\n${error}`);
      throw new Error(this.homey.__('errors.libbiChargeFromGridFailed'), { cause: error });
    }
  }

  /**
   * Whether the Libbi is allowed to charge from the grid.
   */
  public isChargeFromGridEnabled(): boolean {
    return this.getCapabilityValue('libbi_charge_from_grid') === true;
  }

  /**
   * Set how much energy the Libbi should hold when charging from the grid.
   * @param kwh Charge target in kWh
   */
  public async setChargeTarget(kwh: number): Promise<void> {
    const accountClient = this.accountClient;
    if (!accountClient)
      throw new Error(this.homey.__('errors.libbiAccountRequired'));
    try {
      await accountClient.setLibbiChargeTarget(`${this.deviceId}`, kwh * 1000);
      this.setCapabilityValue('libbi_charge_target', kwh).catch(this.logError);
      this.log(`Libbi charge target changed to ${kwh} kWh`);
    } catch (error) {
      this.logError(`Setting the Libbi charge target to ${kwh} kWh failed:\n${error}`);
      throw new Error(this.homey.__('errors.libbiChargeTargetFailed'), { cause: error });
    }
  }

  /**
   * Set the cheap periods of the hub's dual rate tariff on the myenergi
   * account, for all days. The Libbi charges from the grid in the cheapest
   * periods, so this decides when charge from grid can happen.
   * @param periods Comma separated HH:MM-HH:MM periods
   * @param cheapPrice Price inside the periods
   * @param normalPrice Price outside the periods
   */
  public async setCheapTariffPeriods(periods: string, cheapPrice: number, normalPrice: number): Promise<void> {
    const accountClient = this.accountClient;
    if (!accountClient)
      throw new Error(this.homey.__('errors.libbiAccountRequired'));
    let tariffs;
    try {
      tariffs = getTariffBands(periods, cheapPrice, normalPrice);
    } catch (error) {
      if (!(error instanceof TariffInputError))
        throw error;
      throw new Error(this.homey.__(error.key, error.tokens), { cause: error });
    }
    try {
      // The client id ends with the hub serial number, see MyEnergiApp.
      const hubSerial = this.myenergiClientId.split('_').pop();
      const hub = (await accountClient.getHubs()).find(h => `${h.serialNo}` === hubSerial);
      if (!hub)
        throw new Error(this.homey.__('errors.libbiHubNotOnAccount'));
      const current = await accountClient.getDualTariff(hub.hubId);
      if (!current.length)
        throw new Error(this.homey.__('errors.libbiNoDualTariff'));
      await accountClient.saveDualTariff([{ energySetupId: current[0].energySetupId, days: [0, 1, 2, 3, 4, 5, 6], tariffs }]);
      this.log(`Tariff set: ${cheapPrice} in ${periods || 'no periods'}, otherwise ${normalPrice}`);
    } catch (error) {
      this.logError(`Setting the tariff failed:\n${error}`);
      const message = error instanceof Error ? error.message : '';
      const failed = this.homey.__('errors.libbiTariffFailed');
      throw new Error(message ? `${failed} ${message}` : failed, { cause: error });
    }
  }

  /**
   * Event handler for mode capability listener
   * @param value Libbi mode
   * @param opts Options
   */
  private async onCapabilityMode(value: LibbiModeText, opts: unknown): Promise<void> {
    this.log(`Libbi Mode: ${value} - ${opts}`);
    await this.setMode(value);
  }

  /**
   * Event handler for data updates.
   * @param data Libbi data
   */
  protected dataUpdated(data: LibbiData[]) {
    if (process.env.DEBUG === '1') this.log('Received data from driver.');
    if (!this.getAvailable())
      return;
    this.syncAccountCapabilities()
      .then(() => {
        if (Date.now() - this._lastChargeSetupRefresh >= CHARGE_SETUP_REFRESH_INTERVAL)
          return this.refreshChargeSetup();
      })
      .catch(this.logError);
    if (data) {
      data.forEach((libbi: LibbiData) => {
        if (libbi && libbi.sno === this.deviceId) {
          try {
            this.calculateValues(libbi);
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
  public async onAdded(): Promise<void> {
    this.log('LibbiDevice has been added');
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * @param {string} name The new name
   */
  public async onRenamed(name: string): Promise<void> {
    this.log(`LibbiDevice was renamed to ${name}`);
  }

}

module.exports = LibbiDevice;
