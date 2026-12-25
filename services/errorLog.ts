// Keeps the latest errors of the app in memory, for the diagnostics report.

export interface LoggedError {
    time: string;
    source: string;
    message: string;
    count: number;
}

const MAX_ERRORS = 20;
const MAX_LENGTH = 200;
// Names that say nothing about the user, so they are kept in error texts.
const COMMON_NAMES = /^(zappi|eddi|harvi|libbi|hub|home|app)$/i;

function toText(value: unknown): string {
    if (value instanceof Error)
        return `${value.name}: ${value.message}`;
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value) ?? `${value}`;
    } catch {
        return `${value}`;
    }
}

export class ErrorLog {
    private _errors: LoggedError[] = [];

    public add(source: string, parts: unknown[]): void {
        const message = parts.map(toText).join(' ');
        const time = new Date().toISOString();
        const last = this._errors[this._errors.length - 1];
        // The same error over and over must not push out all the others.
        if (last && last.source === source && last.message === message) {
            last.count++;
            last.time = time;
            return;
        }
        this._errors.push({ time, source, message, count: 1 });
        if (this._errors.length > MAX_ERRORS)
            this._errors.shift();
    }

    /**
     * The errors with everything that can identify the user removed.
     * @param secrets Names, serial numbers and keys to remove from the texts
     */
    public anonymized(secrets: Iterable<string>): LoggedError[] {
        // Longest first, so that a secret inside another one leaves no rest.
        const hidden = [...secrets]
            .filter(secret => secret && secret.length >= 3 && !COMMON_NAMES.test(secret))
            .sort((a, b) => b.length - a.length)
            .map(secret => new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'));
        return this._errors.map(error => ({ ...error, message: scrubText(error.message, hidden) }));
    }
}

function scrubText(text: string, secrets: RegExp[]): string {
    return secrets.reduce((result, secret) => result.replace(secret, '(hidden)'), text)
        .replace(/[^\s"'<>(),;:]+@[^\s"'<>(),;:]+/g, '(email)')
        .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '(url)')
        .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '(address)')
        .replace(/\d{6,}/g, '(number)')
        // Keys and tokens: long runs that mix letters and digits.
        .replace(/\b(?=[\w+/=-]*\d)(?=[\w+/=-]*[a-z])[\w+/=-]{16,}/gi, '(hidden)')
        .slice(0, MAX_LENGTH);
}

/**
 * Also keep what an app, driver or device logs as an error.
 * @param target The object whose error method is wrapped
 * @param record Receives the arguments of each error
 */
export function captureErrors(target: { error: (...args: unknown[]) => void }, record: (args: unknown[]) => void): void {
    const log = target.error;
    target.error = (...args: unknown[]) => {
        log.apply(target, args);
        record(args);
    };
}
