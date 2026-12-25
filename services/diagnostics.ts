// Removes what can identify the user from a myenergi status answer, so that a
// diagnostics report is safe to attach to a public bug report.

const HIDDEN = '(hidden)';

// A short code word or number, as myenergi uses for types and states. Not a
// sentence, an email address or a serial number with its usual eight digits.
const CODE = /^(?!.*\d{6})[\w-]{1,24}$/;

// Text is only kept for these fields. Text in any other field, including one
// that myenergi adds later, is hidden.
const SAFE_TEXT: { [field: string]: RegExp } = {
    dat: /^[\d-]+$/,
    tim: /^[\d:]+$/,
    fwv: /^[\dA-Z.]+$/,
    pst: /^[A-F]\d?$/,
    lmo: /^[A-Z_]+$/,
    phaseSetting: CODE,
    deviceClass: CODE,
    productCode: CODE,
    g100LockoutState: CODE,
    ectt1: /^(AC Battery|Generation|Generation & Battery|Grid|Internal Load|Monitor|None|Storage)$/,
    ht1: /^(Tank \d|Radiator|Underfloor|Pool|None)$/,
    asn: /^[\w-]+\.myenergi\.net$/,
};
for (let ct = 2; ct <= 6; ct++)
    SAFE_TEXT[`ectt${ct}`] = SAFE_TEXT.ectt1;
SAFE_TEXT.ht2 = SAFE_TEXT.ht1;

/**
 * Collect the serial numbers in a status answer.
 * @param status A status answer from myenergi
 * @param found Set the serial numbers are added to
 */
export function findSerialNumbers(status: unknown, found: Set<string>): void {
    if (!status || typeof status !== 'object')
        return;
    Object.entries(status).forEach(([field, value]) => {
        if (field === 'sno' && value)
            found.add(`${value}`);
        else
            findSerialNumbers(value, found);
    });
}

/**
 * A copy of a status answer without serial numbers and free text.
 * @param value A status answer, or a part of one
 * @param serials Serial numbers to hide wherever they appear
 * @param field Name of the field that holds the value
 */
export function anonymizeStatus(value: unknown, serials: Set<string>, field = ''): unknown {
    if (Array.isArray(value))
        return value.map(item => anonymizeStatus(item, serials, field));
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, anonymizeStatus(item, serials, name)]));
    if (field === 'sno' || serials.has(`${value}`))
        return HIDDEN;
    if (typeof value === 'string')
        return value === '' || SAFE_TEXT[field]?.test(value) ? value : HIDDEN;
    return value;
}

// Settings with a fixed list of choices. All other text settings are left out,
// since they hold names and serial numbers.
const SAFE_SETTINGS = ['energyRole', 'powerCalculationMode'];
// Capabilities whose text is written by the app itself. Heater names are not
// among them, since the user can choose those.
const TEXT_CAPABILITIES = /^(ct\d_type|charge_mode(_txt|_selector)?|charger_status(_txt)?|zappi_(boost_mode|boost_time|phase_setting)|evcharger_charging_state|battery_charging_state|heater_status|libbi_(status|mode_selector))$/;
const APP_TEXT = /^(?!.*\d{6})[\w :+&()-]{0,40}$/;

/**
 * The device settings that change how values are calculated, without names and
 * serial numbers.
 */
export function anonymizeSettings(settings: { [id: string]: unknown }, serials: Set<string>): { [id: string]: unknown } {
    return Object.fromEntries(Object.entries(settings)
        .filter(([id, value]) => !serials.has(`${value}`)
            && (typeof value === 'number' || typeof value === 'boolean' || SAFE_SETTINGS.includes(id))));
}

/**
 * The capability values of a device, with free text hidden.
 */
export function anonymizeValues(values: { [capability: string]: unknown }, serials: Set<string>): { [capability: string]: unknown } {
    return Object.fromEntries(Object.entries(values).map(([capability, value]) => {
        const safe = value === null || typeof value === 'boolean'
            || (typeof value === 'number' && !serials.has(`${value}`))
            || (typeof value === 'string' && TEXT_CAPABILITIES.test(capability) && APP_TEXT.test(value) && !serials.has(value));
        return [capability, safe ? value : HIDDEN];
    }));
}
