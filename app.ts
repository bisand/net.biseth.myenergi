// import sourceMapSupport from 'source-map-support';
// sourceMapSupport.install();

import Homey from 'homey';
import { MyEnergi, MyEnergiAccount, MyEnergiAccountError } from 'myenergi-api';
import { DataCallbackFunction } from './dataCallbackFunction';
import { Credential } from './models/Credential';
import { MyEnergiHub } from './models/MyEnergiHub';
import { Response } from './models/Result';
import { MyEnergiAccountFake } from './services/MyEnergiAccountFake';
import { MyEnergiFake } from './services/MyEnergiFake';
import { anonymizeSettings, anonymizeStatus, anonymizeValues, findSerialNumbers } from './services/diagnostics';
import { ErrorLog } from './services/errorLog';
import { SchedulerService } from './services/SchedulerService';
import { findHubProblem } from './services/hubProblem';
import { HUB_TIMEOUT_MS, resolveHubAccount, withTimeout, isChargingOrHeating } from './tools';

// Failed polls in a row before the devices of a hub are marked unavailable.
const MAX_FAILED_POLLS = 3;
// How long a status answer is new enough to start devices with.
const STATUS_REUSE_MS = 30 * 1000;
// The settings page saves several keys in a row. They give one restart.
const RESTART_DELAY_MS = 500;
// The settings page does not wait long for an answer.
const DIAGNOSTICS_TIMEOUT_MS = 8 * 1000;
const DEFAULT_POLL_SECONDS = 60;

export class MyEnergiApp extends Homey.App {

  // Poll interval in milliseconds, per client.
  private _pollIntervals: { [clientId: string]: number } = {};
  private _dataUpdateCallbacks: DataCallbackFunction[] = [];
  private _apiBaseUrl = 'https://s18.myenergi.net';

  public clients: { [name: string]: MyEnergi } = {};
  // myenergi account API clients, only for hubs with an account email and password.
  public accountClients: { [name: string]: MyEnergiAccount } = {};
  // One per hub, since each hub has its own poll interval.
  private _schedulers: { [clientId: string]: SchedulerService } = {};
  // Only for hubs that have a shorter interval for charging and heating.
  private _fastPollIntervals: { [clientId: string]: number } = {};
  private _statusRequests = new WeakMap<MyEnergi, { at: number; request: Promise<unknown[]> }>();
  private _restartTimer?: NodeJS.Timeout;
  public fakeClientId = '';
  // Failed status polls in a row, per client.
  private _failedPolls: { [clientId: string]: number } = {};
  // Hubs that have devices but are no longer in the settings.
  private _removedHubs = new Set<string>();
  // The hubs that have lost contact, with when they last answered.
  private _lostHubs: { [clientId: string]: number } = {};
  // When each client last got data.
  private _lastAnswers: { [clientId: string]: number } = {};
  // The latest errors, for the diagnostics report. Never stored.
  public readonly errorLog = new ErrorLog();

  /** Log an error and keep it for the diagnostics report. */
  // The SDK's own error method is left as it is: replacing it stops the app.
  public logError = (...args: unknown[]): void => {
    this.error(...args);
    this.errorLog.add('app', args);
  };
  // Clients that are waiting for an answer to a status request.
  private _pollingClients = new Set<MyEnergi>();

  private async initClients(hubs: MyEnergiHub[]) {
    this.log(`Starting client init...`);
    if (this.clients) {
      Object.keys(this.clients).forEach((key: string) => {
        this.log(key);
        delete this.clients[key];
      });
    }
    this.accountClients = {};
    const signedInAccount = this.homey.settings.get('myenergiAccount');
    const accountClientsByAccount: { [key: string]: MyEnergiAccount } = {};
    this._pollIntervals = {};
    this._fastPollIntervals = {};
    if (hubs) {
      this.clients = {};
      if (process.env.DEBUG === '1') {
        if (!(this.fakeClientId = this.homey.settings.get('fakeClientId'))) {
          this.fakeClientId = `fake_${Date.now()}`;
          this.homey.settings.set('fakeClientId', this.fakeClientId);
        }
        this.clients[this.fakeClientId] = new MyEnergiFake('hub.username', 'hub.password', 'https://fake.url');
        this.accountClients[this.fakeClientId] = new MyEnergiAccountFake('account.email', 'account.password');
      }
      hubs.forEach((hub: MyEnergiHub) => {
        // this.log(hub);
        this.clients[`${hub.hubname}_${hub.username}`] = new MyEnergi(hub.username, hub.password, this._apiBaseUrl);
        const account = resolveHubAccount(hub, signedInAccount);
        if (account) {
          // Hubs on the same account share one client, and with it one sign in.
          const accountKey = `${account.email}\n${account.password}`;
          if (!accountClientsByAccount[accountKey])
            accountClientsByAccount[accountKey] = new MyEnergiAccount(account.email, account.password);
          this.accountClients[`${hub.hubname}_${hub.username}`] = accountClientsByAccount[accountKey];
        }
        this._pollIntervals[`${hub.hubname}_${hub.username}`] = (Number(hub.pollInterval) || DEFAULT_POLL_SECONDS) * 1000;
        if (Number(hub.fastPollInterval) > 0)
          this._fastPollIntervals[`${hub.hubname}_${hub.username}`] = Number(hub.fastPollInterval) * 1000;
        this.log(`Added hub ${hub.hubname} with url ${this._apiBaseUrl}`);
      });
    }

    // Before the first poll, so that it sees what was known about a renamed hub.
    this.moveStateOfRenamedHubs();

    Object.values(this._schedulers).forEach(scheduler => scheduler.stop());
    this._schedulers = {};
    Object.keys(this.clients).forEach(clientId => {
      const interval = this._pollIntervals[clientId] || DEFAULT_POLL_SECONDS * 1000;
      const poll = () => {
        this.pollHub(clientId).catch(this.logError);
      };
      this.log(`Fetching data for ${clientId} every ${interval / 1000} seconds.`);
      poll();
      const scheduler = new SchedulerService(poll, interval);
      scheduler.start();
      this._schedulers[clientId] = scheduler;
    });

    this.checkRemovedHubs().catch(this.logError);

    this.log(`Client init complete.`);
  }

  /** The client id of the hub in the settings that has the serial number of another id. */
  private findRenamedHub(clientId: string): string | undefined {
    const serial = (id: string) => id.slice(id.lastIndexOf('_') + 1);
    return Object.keys(this.clients).find(id => serial(id) === serial(clientId));
  }

  /**
   * A renamed hub is the same hub, so it keeps its failed polls and its lost
   * contact. Without this, the flows for restored contact never start.
   */
  private moveStateOfRenamedHubs() {
    const states: { [clientId: string]: number }[] = [this._failedPolls, this._lostHubs, this._lastAnswers];
    for (const state of states) {
      for (const clientId of Object.keys(state)) {
        const renamed = this.clients[clientId] ? undefined : this.findRenamedHub(clientId);
        if (!renamed)
          continue;
        state[renamed] = state[clientId];
        delete state[clientId];
      }
    }
  }

  private async checkRemovedHubs() {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices())
        await this.checkHubOfDevice(device);
    }
  }

  /**
   * The client id is the name and serial number of a hub, so a renamed hub gets
   * a new one. Its devices are moved to it. A device of a hub that has been
   * removed from the settings gets no data, so it is marked unavailable instead
   * of keeping its old values.
   */
  public async checkHubOfDevice(device: Homey.Device) {
    const clientId = device.getStoreValue('myenergiClientId');
    if (this.clients[clientId])
      return;
    const renamed = this.findRenamedHub(`${clientId}`);
    if (renamed) {
      await device.setStoreValue('myenergiClientId', renamed);
      (device as unknown as { myenergiClientId: string }).myenergiClientId = renamed;
      // A hub without contact stays unavailable until it answers.
      if (this._lostHubs[renamed] === undefined)
        await device.setAvailable().catch(this.logError);
      return;
    }
    this._removedHubs.add(clientId);
    delete this._lostHubs[`${clientId}`];
    await device.setUnavailable(this.homey.__('errors.hubNotInSettings'))
      .catch(this.logError);
  }

  private requestStatus(client: MyEnergi): Promise<unknown[]> {
    // The API client has no time limit of its own.
    const request = withTimeout(client.getStatusAll() as Promise<unknown[]>, HUB_TIMEOUT_MS);
    this._statusRequests.set(client, { at: Date.now(), request });
    return request;
  }

  /**
   * The status of a hub, without a new request when one was just made. Used by
   * devices that start, so that they do not ask the hub one by one.
   */
  public async getRecentStatus(client: MyEnergi): Promise<unknown[]> {
    const last = this._statusRequests.get(client);
    if (last && Date.now() - last.at < STATUS_REUSE_MS) {
      const data = await last.request.catch(() => undefined);
      if (Array.isArray(data) && data.length > 0)
        return data;
    }
    const data = await this.requestStatus(client);
    return Array.isArray(data) ? data : [];
  }

  /**
   * Restart the clients after a settings change.
   */
  private scheduleRestart() {
    if (this._restartTimer)
      this.homey.clearTimeout(this._restartTimer);
    this._restartTimer = this.homey.setTimeout(() => {
      this.initClients(this.homey.settings.get('myenergiHubs')).catch(this.logError);
    }, RESTART_DELAY_MS);
  }

  /**
   * Fetch the status of one hub and relay it to the drivers.
   */
  private async pollHub(clientId: string) {
    const client: MyEnergi = this.clients[clientId] as MyEnergi;
    // The previous request to this hub has not finished yet.
    if (this._pollingClients.has(client))
      return;
    this._pollingClients.add(client);
    try {
      this.log(`Fetching data for ${clientId}`);
      const data = await this.requestStatus(client).catch(this.logError);
      // The clients were replaced while waiting, so this answer is out of date.
      if (this.clients[clientId] !== client)
        return;
      // getStatusAll hides every failure (wrong serial or API key, no connection)
      // as an empty array. There is no data at all when the time limit is passed.
      const ok = !!data && !(Array.isArray(data) && data.length === 0);
      if (ok)
        this._lastAnswers[clientId] = Date.now();
      // A hub that does not answer is asked at the normal interval again.
      this.adjustPollInterval(clientId, ok && isChargingOrHeating(data));
      await this.updateHubAvailability(clientId, ok);
      if (data)
        this._dataUpdateCallbacks.forEach(callback => {
          try {
            callback(data);
          } catch (error) {
            this.logError(error);
          }
        });
    } finally {
      this._pollingClients.delete(client);
    }
  }

  /** Ask a hub more often while something is charging or heating, if it is set to. */
  private adjustPollInterval(clientId: string, active: boolean) {
    const normal = this._pollIntervals[clientId] || DEFAULT_POLL_SECONDS * 1000;
    const fast = this._fastPollIntervals[clientId];
    this._schedulers[clientId]?.setInterval(active && fast && fast < normal ? fast : normal);
  }

  /**
   * Marks the devices of a hub unavailable after a few failed polls in a row,
   * and available again on the first poll that returns data.
   */
  private async updateHubAvailability(clientId: string, ok: boolean) {
    // A hub that is back in the settings: the first answer, or the first failure,
    // replaces the message about the removed hub.
    if (this._removedHubs.delete(clientId))
      this._failedPolls[clientId] = ok ? MAX_FAILED_POLLS : MAX_FAILED_POLLS - 1;
    const previous = this._failedPolls[clientId] || 0;
    const failures = ok ? 0 : previous + 1;
    this._failedPolls[clientId] = failures;
    if (ok ? previous < MAX_FAILED_POLLS : failures !== MAX_FAILED_POLLS)
      return;
    const hub = clientId.slice(0, clientId.lastIndexOf('_'));
    if (ok) {
      this.log(`myenergi data for ${clientId} is back.`);
      // A hub that was only removed and added again never lost contact.
      const since = this._lostHubs[clientId];
      if (since !== undefined) {
        delete this._lostHubs[clientId];
        this.triggerHubFlow('myenergi_connection_restored', { hub, minutes: Math.round((Date.now() - since) / 60000) });
      }
    } else {
      // No answer yet since the app started: count from now.
      this._lostHubs[clientId] = this._lastAnswers[clientId] ?? Date.now();
      this.triggerHubFlow('myenergi_connection_lost', { hub });
      const message = (hub: string) => `No data from myenergi for ${hub} in ${failures} tries. Check the hub serial number and API key.`;
      this.error(message(clientId));
      // The report gets the number of the hub, since its name would stay in
      // the list after the hub is removed.
      this.errorLog.add('app', [message(`hub ${Object.keys(this.clients).indexOf(clientId) + 1}`)]);
    }
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        if (device.getStoreValue('myenergiClientId') !== clientId)
          continue;
        await (ok
          ? device.setAvailable()
          : device.setUnavailable(this.homey.__('errors.noHubData'))
        ).catch(this.logError);
      }
    }
  }

  /** Start the flows of a trigger that belongs to the app, not to a device. */
  private triggerHubFlow(id: string, tokens: { [name: string]: string | number }) {
    try {
      this.homey.flow.getTriggerCard(id).trigger(tokens).catch(this.logError);
    } catch (error) {
      this.logError(error);
    }
  }

  /**
   * The longest time between two readings from a hub that energy is still
   * calculated over. A longer gap means data was missing, so what happened is
   * unknown. The half interval of margin keeps the energy after two missed
   * polls, also when the answer is late.
   */
  public getMaxEnergyGapSeconds(clientId: string): number {
    const interval = this._pollIntervals[clientId] || DEFAULT_POLL_SECONDS * 1000;
    return Math.max(210, 3.5 * interval / 1000);
  }

  public registerDataUpdateCallback(callback: DataCallbackFunction) {
    this._dataUpdateCallbacks.push(callback);
  }

  private async checkCredential(apiBaseUrl: string, username: string, password: string): Promise<boolean> {
    try {
      const client = new MyEnergi(username, password, apiBaseUrl);
      const data = await withTimeout(client.getStatusAll() as Promise<unknown[]>, HUB_TIMEOUT_MS).catch(this.logError);
      this.log(`Credential check: ${JSON.stringify(data)}`);
      // The API client returns an empty array when authentication fails,
      // while a successful request always contains at least one entry
      // (the active server name). An empty result means bad credentials.
      if (data && Array.isArray(data) && data.length > 0) {
        return true;
      }
    } catch (error) {
      this.log(`Credential check error: ${JSON.stringify(error)}`);
    }
    return false;
  }

  /**
 * onInit is called when the app is initialized.
 */
  public async onInit() {

    // Start debugger, unless one is already listening (homey app run
    // starts the container with the inspector active).
    if (process.env.DEBUG === '1') {
      const inspector = await import('node:inspector');
      if (!inspector.url()) {
        inspector.open(9229, '0.0.0.0', false);
      }
      // debugger;
    }

    const myenergiHubs = this.homey.settings.get('myenergiHubs');
    const apiBaseUrl = this.homey.settings.get('apiBaseUrl');
    if (apiBaseUrl)
      this._apiBaseUrl = apiBaseUrl;
    this.initClients(myenergiHubs);

    this.homey.settings.on('set', async key => {

      const apiBaseUrl = this.homey.settings.get('apiBaseUrl');
      const hubs = this.homey.settings.get('myenergiHubs');

      if (key === 'apiBaseUrl') {
        this.log(`Saved apiBaseUrl ${apiBaseUrl}`);
        if (apiBaseUrl)
          this._apiBaseUrl = apiBaseUrl;
      }
      if (key === 'myenergiHubs') {
        this.log(`Saved myenergiHubs ${JSON.stringify(hubs, (k, v) => (k === 'password' || k === 'accountPassword') ? '***' : v)}`);
      }
      if (key === 'apiBaseUrl' || key === 'myenergiHubs' || key === 'myenergiAccount')
        this.scheduleRestart();
    });

    // Signing out removes the signed-in account.
    this.homey.settings.on('unset', async key => {
      if (key === 'myenergiAccount')
        this.scheduleRestart();
    });

    this.log('myenergi app has been initialized');
  }

  /*******************
   * API functions   * 
   *******************/

  /**
   * A report for bug reports, without serial numbers, names, API keys or
   * account details.
   */
  public async getDiagnostics() {
    // Read before the report asks the hubs for their status.
    const lastAnswers = { ...this._lastAnswers };
    const hubs = await Promise.all(Object.entries(this.clients).map(async ([clientId, client]) => ({
      clientId,
      status: await withTimeout(this.getRecentStatus(client), DIAGNOSTICS_TIMEOUT_MS).catch(() => [] as unknown[]),
    })));
    const devices = Object.entries(this.homey.drivers.getDrivers())
      .flatMap(([type, driver]) => driver.getDevices().map(device => ({ type, device })));

    const serials = new Set<string>();
    hubs.forEach(hub => {
      serials.add(hub.clientId.slice(hub.clientId.lastIndexOf('_') + 1));
      findSerialNumbers(hub.status, serials);
    });
    devices.forEach(({ device }) => {
      const id = device.getData()?.id;
      if (id)
        serials.add(`${id}`);
    });

    // Everything that must not show up in an error text.
    const secrets = new Set<string>(serials);
    const account = this.homey.settings.get('myenergiAccount');
    [account, ...(this.homey.settings.get('myenergiHubs') || [])].forEach(entry => {
      Object.values(entry || {}).forEach(value => {
        if (typeof value === 'string')
          secrets.add(value);
      });
    });
    Object.keys(this.clients).forEach(clientId => secrets.add(clientId).add(clientId.slice(0, clientId.lastIndexOf('_'))));
    devices.forEach(({ device }) => {
      secrets.add(device.getName());
      secrets.add(`${device.getSettings().siteName || ''}`);
    });

    return {
      created: new Date().toISOString(),
      appVersion: this.manifest.version,
      homeyVersion: this.homey.version,
      homeyPlatform: this.homey.platform || 'local',
      homeyPlatformVersion: this.homey.platformVersion || 1,
      customApiBaseUrl: this._apiBaseUrl !== 'https://s18.myenergi.net',
      hubs: hubs.map(({ clientId, status }, index) => ({
        hub: index + 1,
        pollSeconds: (this._pollIntervals[clientId] || DEFAULT_POLL_SECONDS * 1000) / 1000,
        fastPollSeconds: this._fastPollIntervals[clientId] ? this._fastPollIntervals[clientId] / 1000 : null,
        failedPolls: this._failedPolls[clientId] || 0,
        lastAnswer: lastAnswers[clientId] ? new Date(lastAnswers[clientId]).toISOString() : null,
        accountSignIn: !!this.accountClients[clientId],
        status: anonymizeStatus(status, serials),
      })),
      errors: this.errorLog.anonymized(secrets),
      devices: devices.map(({ type, device }) => ({
        type,
        hub: hubs.findIndex(hub => hub.clientId === device.getStoreValue('myenergiClientId')) + 1 || null,
        available: device.getAvailable(),
        settings: anonymizeSettings(device.getSettings(), serials),
        values: anonymizeValues(Object.fromEntries(device.getCapabilities()
          .map((capability: string) => [capability, device.getCapabilityValue(capability)])), serials),
      })),
    };
  }

  /**
   * For the settings page: when each hub last answered, and for a hub that
   * fails, why. The page gets no API keys back.
   */
  public async getHubStatus() {
    const hubs: MyEnergiHub[] = this.homey.settings.get('myenergiHubs') || [];
    return Promise.all(hubs.map(async hub => {
      const clientId = `${hub.hubname}_${hub.username}`;
      const lastAnswer = this._lastAnswers[clientId];
      const failedPolls = this._failedPolls[clientId] || 0;
      return {
        hubname: hub.hubname,
        username: hub.username,
        lastAnswer: lastAnswer ? new Date(lastAnswer).toISOString() : null,
        failedPolls,
        problem: failedPolls ? await findHubProblem(this._apiBaseUrl, hub.username, hub.password, DIAGNOSTICS_TIMEOUT_MS) : null,
      };
    }));
  }

  /**
   * Validate credentials API call
   * @param body Credentials
   */
  public async validateCredentials(body: Credential): Promise<Response> {
    const res = await this.checkCredential(body.apiBaseUrl || this._apiBaseUrl, body.username, body.password).catch(this.logError);
    return res ? { result: 'ok' } : { result: 'error' } as Response;
  }

  /**
   * Look up the hubs of a myenergi account, with their serial numbers and
   * API keys, so the settings page can fill them in.
   * @param body Account email (username) and password
   */
  public async getAccountHubs(body: Credential): Promise<Response> {
    try {
      const hubs = await new MyEnergiAccount(body.username, body.password).getHubs();
      return { result: 'ok', hubs: hubs.map(hub => ({ hubName: hub.hubName, serialNo: `${hub.serialNo}`, apiKey: hub.hubPassword })) };
    } catch (error) {
      this.log(`Account hub lookup failed: ${error}`);
      const authFailed = error instanceof MyEnergiAccountError && error.authFailed;
      return { result: authFailed ? 'error' : 'unavailable', message: error instanceof Error ? error.message : `${error}` };
    }
  }

  /**
   * Validate myenergi account credentials API call
   * @param body Account email (username) and password
   */
  public async validateAccountCredentials(body: Credential): Promise<Response> {
    try {
      await new MyEnergiAccount(body.username, body.password).login();
      return { result: 'ok' };
    } catch (error) {
      this.log(`Account credential check failed: ${error}`);
      const authFailed = error instanceof MyEnergiAccountError && error.authFailed;
      return { result: authFailed ? 'error' : 'unavailable', message: error instanceof Error ? error.message : `${error}` };
    }
  }
}

module.exports = MyEnergiApp;
