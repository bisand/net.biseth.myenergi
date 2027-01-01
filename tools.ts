import { EddiMode, TariffBand } from 'myenergi-api';

/**
 * Reject when a promise has not settled within the time limit. The work behind
 * the promise is not cancelled, but the caller no longer waits for it.
 * @param promise The work to wait for
 * @param ms Time limit in milliseconds
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer within ${ms / 1000} seconds.`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// myenergi can report the old value for a short while after a command, which
// must not be taken for a change back.
export const COMMAND_SETTLE_MS = 30 * 1000;

// How long a request to a hub may take before it counts as failed.
export const HUB_TIMEOUT_MS = 30 * 1000;

/**
 * The same client, with a time limit on every request. The API client has none
 * of its own. A request that is given up on is not cancelled, so a command can
 * still reach the device later.
 */
export function withRequestTimeouts<T extends object>(client: T): T {
    return new Proxy(client, {
        get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== 'function')
                return value;
            return (...args: unknown[]) => {
                const result = value.apply(target, args);
                return result && typeof result.then === 'function' ? withTimeout(result, HUB_TIMEOUT_MS) : result;
            };
        },
    });
}

/** A tariff period the user wrote which cannot be read, with its text to translate. */
export class TariffInputError extends Error {
    constructor(message: string, public readonly key: string, public readonly tokens: { [name: string]: string }) {
        super(message);
    }
}

/**
 * Turn cheap periods like "23:45-05:00, 13:00-17:00" into tariff bands that
 * cover the whole day. Periods may cross midnight and overlap. No periods
 * gives the normal price all day.
 * @param periods Comma separated HH:MM-HH:MM periods
 * @param cheapPrice Price inside the periods
 * @param normalPrice Price outside the periods
 */
export function getTariffBands(periods: string, cheapPrice: number, normalPrice: number): TariffBand[] {
    const toMinutes = (time: string): number => {
        const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
        const minutes = match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
        if (!match || Number(match[2]) > 59 || minutes > 1440)
            throw new TariffInputError(`Invalid time "${time.trim()}". Use HH:MM, e.g. 23:45.`, 'errors.invalidTime', { time: time.trim() });
        return minutes;
    };

    const cheap: boolean[] = new Array(1440).fill(false);
    for (const period of periods.split(',').filter(p => p.trim())) {
        const [from, to, extra] = period.split('-');
        if (to === undefined || extra !== undefined)
            throw new TariffInputError(`Invalid period "${period.trim()}". Use HH:MM-HH:MM, e.g. 23:45-05:00.`, 'errors.invalidPeriod', { period: period.trim() });
        const start = toMinutes(from);
        // A period ending where it starts, like 00:00-24:00, is the whole day.
        const length = ((toMinutes(to) - start + 1440) % 1440) || 1440;
        for (let i = 0; i < length; i++)
            cheap[(start + i) % 1440] = true;
    }

    const bands: TariffBand[] = [];
    for (let m = 0; m < 1440; m++) {
        const price = cheap[m] ? cheapPrice : normalPrice;
        const last = bands[bands.length - 1];
        if (last && last.price === price)
            last.toMinutes = m + 1;
        else
            bands.push({ fromMinutes: m, toMinutes: m + 1, price });
    }
    return bands;
}

/**
 * Seconds since the last power measurement, or 0 when the gap is too long to
 * tell what happened in between.
 */
function secondsToAccumulate(lastCalculation: Date, maxGapSeconds: number): number {
    const seconds = Math.abs((new Date().getTime() - lastCalculation.getTime()) / 1000);
    return seconds > maxGapSeconds ? 0 : seconds;
}

/**
 * Calculate accumulated kWh since last power measurement
 * @param maxGapSeconds Nothing is added when the last measurement is older than this
 * @returns Accumulated kWh 
 */
export function calculateEnergy(lastCalculation: Date, lastPower: number, currentPower: number, lastEnergy: number, maxGapSeconds = Infinity): number {
    const seconds = secondsToAccumulate(lastCalculation, maxGapSeconds);
    const energy: number = lastEnergy + ((((lastPower + currentPower) / 2) * seconds) / 3600000);
    // this.log(`Energy algo: ${lastEnergy} + ((((${lastPower} + ${currentPower}) / 2) * ${seconds}) / 3600000)`);
    return energy;
}

/**
 * Splits the energy accumulated between two power measurements into imported
 * (positive power) and exported (negative power) kWh.
 *
 * Power is taken to move linearly between the two samples, so an interval where
 * it crosses zero is divided at the crossing. Clamping both endpoints to zero
 * and taking a trapezoid instead would over-count both directions, and crediting
 * the whole interval to the sign of the latest sample under-counts the other one.
 */
export function calculateDirectionalEnergy(lastCalculation: Date, lastPower: number, currentPower: number, maxGapSeconds = Infinity): { imported: number; exported: number } {
    const seconds = secondsToAccumulate(lastCalculation, maxGapSeconds);
    const toKwh = (wattSeconds: number): number => wattSeconds / 3600000;

    // No sign change: the trapezoid over the whole interval is already exact.
    if (lastPower >= 0 && currentPower >= 0)
        return { imported: toKwh(((lastPower + currentPower) / 2) * seconds), exported: 0 };
    if (lastPower <= 0 && currentPower <= 0)
        return { imported: 0, exported: toKwh(((Math.abs(lastPower) + Math.abs(currentPower)) / 2) * seconds) };

    // Crosses zero: each direction is a triangle either side of the crossing.
    const crossing = Math.abs(lastPower) / (Math.abs(lastPower) + Math.abs(currentPower));
    const before = (Math.abs(lastPower) / 2) * (crossing * seconds);
    const after = (Math.abs(currentPower) / 2) * ((1 - crossing) * seconds);
    return lastPower > 0
        ? { imported: toKwh(before), exported: toKwh(after) }
        : { imported: toKwh(after), exported: toKwh(before) };
}

/**
 * Generates a fake Zappi EV charger that can be used for testing/debug porposes.
 * @returns A fake Zappi object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getFakeZappi(myenergiClientId: string, id: string, name: string): any {
    return {
        name: name,
        data: {
            id: id,
        },
        icon: 'icon.svg',
        store: {
            myenergiClientId: myenergiClientId
        },
        capabilities: [
            "onoff",
            "charge_mode_selector",
            "set_minimum_green_level",
            "button.reset_meter",
            "button.reload_capabilities",
            "charge_mode",
            "charge_mode_txt",
            "charger_status",
            "charger_status_txt",
            "measure_power",
            "measure_current",
            "measure_voltage",
            "measure_frequency",
            "charge_session_consumption",
            "meter_power",
            "zappi_boost_mode",
            "minimum_green_level",
            "zappi_boost_kwh",
            "zappi_boost_time",
            "zappi_boost_kwh_remaining",
            "ev_connected"
        ],
        capabilitiesOptions: {}
    };
}

/**
 * Generates a fake Zappi EV charger that can be used for testing/debug porposes.
 * @returns A fake Zappi object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getFakeEddi(myenergiClientId: string, id: string, name: string): any {
    return {
        name: name,
        data: {
            id: id,
        },
        icon: 'icon.svg',
        store: {
            myenergiClientId: myenergiClientId
        },
        capabilities: [
            'onoff',
            'heater_status',
            'meter_power',
            'meter_power_ct1',
            'meter_power_ct2',
            'measure_power_ct1',
            'measure_power_ct2',
            'measure_current_ct1',
            'measure_current_ct2',
            'heater_1_name',
            'heater_2_name',
            'measure_power_generated',
            'meter_power_generated',
            'measure_voltage',
        ],
        capabilitiesOptions: {}
    };
}


export function getFakeZappiData(serialNumber = 99999999, phaseSetting = "auto") {
    return { "sno": serialNumber, "dat": getDate(), "tim": getTime(), "ectp2": -3, "ectt1": "Internal Load", "ectt2": "None", "ectt3": "None", "bsm": 0, "bst": 0, "cmt": 255, "dst": 1, "div": 0, "frq": getRandom(51, 49), "fwv": "3300S0.000", "grd": getRandomInt(10000), "pha": 1, "pri": 1, "sta": 1, "tz": 0, "vol": getRandomInt(2400, 2200), "che": 59.91, "bss": 0, "lck": 0, "pst": "A", "zmo": 1, "zs": 20, "rdc": 3, "rac": 1, "rrac": 2, "zsl": 20, "ectt4": "None", "ectt5": "None", "ectt6": "None", "newAppAvailable": false, "newBootloaderAvailable": false, "beingTamperedWith": false, "batteryDischargeEnabled": false, "mgl": 32, "sbh": 6, "sbk": 22, "sbm": 15, "phaseSetting": phaseSetting };
}

export function getFakeHarviData(serialNumber = 99999998) {
    return { "sno": serialNumber, "dat": getDate(), "tim": getTime(), "ectp1": getRandomInt(15000), "ectp2": getRandomInt(15000), "ectp3": getRandomInt(15000), "ectt1": "Grid", "ectt2": "Grid", "ectt3": "Grid", "ect1p": 1, "ect2p": 2, "ect3p": 3, "fwv": "3170S0.000" }
}

export function getFakeEddiData(serialNumber = 99999997, eddiMode: EddiMode = EddiMode.Off) {
    return {
        bsm: 0,                         // Boost-Manual
        bst: 0,                         // Boost-Timed
        cmt: 255,                       // Command Tries
        dat: getDate(),                 // Date of Data
        dcv: 0,                         // Device Config Version
        div: getRandomInt(2000),            // Diverted Power (Load power)
        dst: 0,                         // Daylight savings time
        ectp1: getRandomInt(2500),      // CT 1 Power (Watts)
        ectp2: getRandomInt(4000),      // CT 2 Power
        ectp3: 0,                       // CT 3 Power
        ectp4: 0,                       // CT 4 Power
        ectp5: 0,                       // CT 5 Power
        ectp6: 0,                       // CT 6 Power
        ectt1: "Grid",                  // CT 1 Type (AC Battery, Generation, Generation & Battery, Grid, Internal Load, Monitor, None, Storage)
        ectt2: "Generation",            // CT 2 Type
        ectt3: "None",                  // CT 3 Type
        ectt4: "None",                  // CT 4 Type
        ectt5: "None",                  // CT 5 Type
        ectt6: "None",                  // CT 6 Type
        eli: false,                     // Ethernet Link Up
        frq: getRandom(51, 49),         // Frequency
        fwv: "3300S0.000",              // Firmware Version
        gen: getRandomInt(5000),        // Gen Power (Watts)
        grd: getRandomInt(10000),       // Grid Power (Watts)
        hno: getRandomInt(2),           // Heater No
        ht1: "Tank 1",                  // Heater Types for heaters 1 (None, Tank 1, Tank 2, Radiator, Underfloor, Pool)
        ht2: "Pool",                    // Heater Types for heaters 2
        naa: false,                     // New App Available
        nba: false,                     // New Bootloader Available
        pha: 1,                         // Phase
        pri: getRandomInt(7),           // Priority
        r1a: getRandomInt(1),           // Relay 1 Active
        r2a: getRandomInt(1),           // Relay 2 Active
        r1b: 0,                         // Relay 1 Boost Type (0=Not boostable, 1=Boiler, 2=Heat Pump, 3=Battery)
        r2b: 1,                         // Relay 2 Boost Type
        rbc: 1,                         // Relay Board Connected
        rbt: new Date().getSeconds(),   // Remaining boost time (Manual Boost)
        sno: serialNumber,              // Serial No of unit
        sta: eddiMode === EddiMode.Off ? 6 : getRandomInt(5),   // State (0=Starting, 1=Waiting for export, 2=DSR, 3=Diverting, 4=Boosting, 5=Hot, 6=Stopped)
        tim: getTime(),                 // Time of Data
        tp1: getRandom(80, 60),         // Temp Probe 1 temp
        tp2: getRandom(80, 60),         // Temp Probe 2 temp
        tz: 3,                          // Time Zone
        vol: getRandomInt(2400, 2200),  // Voltage
        vhu: false,                     // Virtual Hub
        wli: false,                     // WiFi link. The WiFi link is up
    }
}

/**
 * Generate random number with a max value.
 * @param {number} max Maximum number
 * @returns {number} Random number.
 */
function getRandomInt(max: number, min = 0): number {
    return Math.floor(Math.random() * (max - min) + min);
}

function getRandom(max: number, min = 0): number {
    return Number((Math.random() * (max - min) + min).toFixed(2))
}

function getDate(): string {
    const d = new Date();
    return `${d.getDate()}-${d.getMonth() + 1}-${d.getFullYear()}`
}

function getTime(): string {
    const d = new Date();
    return `${d.getHours()}:${d.getMinutes() + 1}:${d.getSeconds()}`
}

export function getFakeLibbiData(serialNumber = 99999996, mode: string | number = "BALANCE") {
    return { "sno": serialNumber, "dat": getDate(), "tim": getTime(), "soc": getRandomInt(100, 20), "sta": getRandomInt(6, 4), "lmo": mode, "gen": getRandomInt(4000), "grd": getRandomInt(2000), "frq": getRandom(51, 49), "vol": getRandomInt(2400, 2200), "che": 12.34, "pri": 1, "cmt": 254, "mbc": 10200, "mic": 5000, "pha": 1, "fwv": "3702S5.010", "ectt1": "Internal Load", "ectt2": "Grid", "ectt3": "None", "ectt4": "None", "ectt5": "None", "ectt6": "None", "newAppAvailable": false, "newBootloaderAvailable": false, "batteryDischargeEnabled": true };
}

/**
 * Which myenergi account sign-in a hub uses. That is the account signed in
 * on the settings page, unless the hub has its own, different account
 * filled in. A hub's copy of the signed-in account is ignored, since the
 * signed-in one is the one kept up to date.
 * @param hub The hub's own account fields
 * @param signedIn The account signed in on the settings page, if any
 */
export function resolveHubAccount(
    hub: { accountEmail?: string; accountPassword?: string },
    signedIn?: { email?: string; password?: string } | null,
): { email: string; password: string } | null {
    const hasSignedIn = !!(signedIn && signedIn.email && signedIn.password);
    if (hub.accountEmail && hub.accountPassword && !(hasSignedIn && hub.accountEmail === signedIn?.email))
        return { email: hub.accountEmail, password: hub.accountPassword };
    if (hasSignedIn)
        return { email: signedIn?.email as string, password: signedIn?.password as string };
    return null;
}

/**
 * Check whether a myenergi control command succeeded. The server reports
 * status 0 for success, but some endpoints (e.g. the Zappi phase setting)
 * return it as the string "0" instead of a number, so compare numerically.
 * @param result Response object from a myenergi cgi command
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isCommandSuccessful(result: any): boolean {
    if (result === null || result === undefined || result.status === null || result.status === undefined || result.status === '')
        return false;
    return Number(result.status) === 0;
}

/**
 * Check whether a device's telemetry timestamp is stale. The myenergi
 * server keeps returning the last received report when a device stops
 * sending telemetry (e.g. a CT-powered Harvi on solar panels going dark
 * at night), so old data must be detected by its timestamp.
 * @param dat Date of data as reported by the API (dd-mm-yyyy, UTC)
 * @param tim Time of data as reported by the API (hh:mm or hh:mm:ss, UTC)
 * @param maxAgeMinutes Data older than this is considered stale
 */
export function isDataStale(dat?: string, tim?: string, maxAgeMinutes = 15): boolean {
    if (!dat || !tim)
        return false;
    try {
        const [day, month, year] = dat.split('-').map(Number);
        const [hour, minute, second] = tim.split(':').map(Number);
        if (!year || !month || !day)
            return false;
        const timestamp = Date.UTC(year, month - 1, day, hour || 0, minute || 0, second || 0);
        return (Date.now() - timestamp) > maxAgeMinutes * 60 * 1000;
    } catch {
        return false;
    }
}

/**
 * True when the status of a hub shows a Zappi that charges a car or an Eddi that
 * heats. The state numbers 3 (diverting) and 4 (boosting) are the same for both.
 */
export function isChargingOrHeating(data: unknown): boolean {
    if (!Array.isArray(data))
        return false;
    const active = (device: { sta?: number }) => device.sta === 3 || device.sta === 4;
    return data.some((entry: { zappi?: { sta?: number; pst?: string }[]; eddi?: { sta?: number }[] }) =>
        !!entry?.zappi?.some(zappi => zappi.pst !== 'A' && active(zappi)) || !!entry?.eddi?.some(active));
}
