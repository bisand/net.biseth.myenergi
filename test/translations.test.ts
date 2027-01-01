import assert from 'node:assert';
import { describe, it } from 'node:test';
import { readProjectJson } from './support/homey';

const LANGUAGES = ['en', 'no', 'nl', 'sv', 'de'];

// Names, units and terms which are written the same way in every language.
const NEUTRAL = new Set([
    'myenergi', 'Eddi', 'Harvi', 'Libbi', 'Zappi',
    'CT1', 'CT2', 'CT3', 'CT4', 'CT5', 'CT6', 'DSR', 'Boost',
    'kWh', '23:45-05:00, 13:00-17:00',
]);

// Units are not translated, and isApproximated is never shown to the user.
const SKIPPED_KEYS = new Set(['units', 'isApproximated']);

function findProblems(node: unknown, path: string, problems: string[]): string[] {
    if (!node || typeof node !== 'object')
        return problems;

    const text = node as Record<string, unknown>;
    if (typeof text.en === 'string' && !NEUTRAL.has(text.en)) {
        const missing = LANGUAGES.filter((language) => !text[language]);
        if (missing.length > 0)
            problems.push(`${path} lacks ${missing.join(', ')}`);
    }

    for (const [key, value] of Object.entries(text)) {
        if (!SKIPPED_KEYS.has(key))
            findProblems(value, `${path}.${key}`, problems);
    }
    return problems;
}

/** Every key of a language file with the tokens of its text. */
function describeTexts(node: object, path = ''): string[] {
    return Object.entries(node).flatMap(([key, value]) => typeof value === 'string'
        ? [`${path}${key} ${(value.match(/__\w+?__/g) ?? []).sort().join(' ')}`]
        : describeTexts(value, `${path}${key}.`)).sort();
}

describe('Translations', () => {
    it('has every text of the app in all five languages', () => {
        assert.deepStrictEqual(findProblems(readProjectJson('app.json'), 'app', []), []);
    });

    it('has the same keys and tokens in every language file', () => {
        const english = describeTexts(readProjectJson('locales', 'en.json'));
        for (const language of LANGUAGES)
            assert.deepStrictEqual(describeTexts(readProjectJson('locales', `${language}.json`)), english, language);
    });
});
