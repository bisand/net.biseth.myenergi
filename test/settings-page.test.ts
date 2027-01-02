/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Runs the app settings page in a simulated browser, against a fake Homey
 * settings API.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { flush } from './support/harness';

// jsdom has no types here, and the app is built without the DOM types.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom');

const HUB = { hubname: 'Home', username: '12345678', password: 'key', pollInterval: 60, accountEmail: '', accountPassword: '' };

async function openPage(stored: { [key: string]: any } = {}, given: { [path: string]: any } = {}) {
    const { window } = new JSDOM(readFileSync('settings/index.html', 'utf8'), { runScripts: 'dangerously' });
    window.Element.prototype.scrollIntoView = () => { };
    const requests: [string, any][] = [];
    const answers: { [path: string]: any } = { '/login/': { result: 'ok' }, '/account-login/': { result: 'ok' }, ...given };
    const alerts: unknown[] = [];
    window.onHomeyReady({
        ready: () => { },
        get: (key: string, done: any) => done(null, stored[key]),
        set: (key: string, value: unknown, done: any) => { stored[key] = JSON.parse(JSON.stringify(value)); done(null); },
        unset: (key: string, done: any) => { delete stored[key]; done(null); },
        alert: (error: unknown) => alerts.push(error),
        confirm: (_text: string, _icon: string, done: any) => done(null, true),
        api: (_method: string, path: string, body: any, done: any) => {
            // Copied, since objects made in the page differ from ours.
            requests.push([path, JSON.parse(JSON.stringify(body))]);
            done(null, answers[path]);
        },
    });
    await flush();

    const get = (selector: string) => window.document.querySelector(selector);
    const field = (name: string, hub = 0) => get(`#hub${hub}_${name}`);
    return {
        stored, requests, answers, alerts, get, field,
        type(name: string, value: string) {
            const input = field(name);
            input.value = value;
            input.dispatchEvent(new window.Event('input'));
        },
        async click(selector: string) {
            get(selector).click();
            await flush();
        },
    };
}

describe('settings page', () => {
    it('shows the saved hubs', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        assert.equal(page.field('hubname').value, 'Home');
        assert.equal(page.get('#apiBaseUrl').value, 'https://s18.myenergi.net');
    });

    it('checks and saves a hub added by hand', async () => {
        const page = await openPage();
        await page.click('#addHub');
        page.type('hubname', ' My house ');
        page.type('username', '12345678');
        page.type('password', 'key');
        page.type('pollInterval', '2');
        await page.click('#saveHubs');
        assert.deepEqual(page.requests, [['/login/', { username: '12345678', password: 'key', apiBaseUrl: 'https://s18.myenergi.net' }]]);
        assert.deepEqual(page.stored.myenergiHubs, [{ ...HUB, hubname: 'My_house', pollInterval: 5 }]);
        assert.deepEqual(page.alerts, []);
    });

    it('shows when a hub last answered, and why it does not', async () => {
        const page = await openPage({ myenergiHubs: [HUB] }, {
            '/hub-status/': [{ hubname: 'Home', username: '12345678', lastAnswer: '2026-06-15T12:00:00.000Z', failedPolls: 3, problem: 'credentials' }],
        });
        assert.match(page.get('.hub-answer').textContent, /^Last answer from myenergi: .*Failed tries since then: 3\.$/);
        assert.match(page.get('.hub-problem').textContent, /does not accept/);
        assert.match(page.get('.hub-sub').textContent, /no answer/);
        assert.ok(page.get('.hub-card').classList.contains('has-problem'));
    });

    it('shows no status for a hub that is not saved', async () => {
        const page = await openPage();
        await page.click('#addHub');
        assert.equal(page.get('.hub-live').hidden, true);
    });

    it('saves a shorter interval for charging only when one is given', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        page.type('fastPollInterval', '2');
        await page.click('#saveHubs');
        assert.deepEqual(page.stored.myenergiHubs, [{ ...HUB, fastPollInterval: 5 }]);
        page.type('fastPollInterval', '');
        await page.click('#saveHubs');
        assert.deepEqual(page.stored.myenergiHubs, [HUB]);
    });

    it('saves nothing when a hub is wrong', async () => {
        const page = await openPage();
        await page.click('#addHub');
        page.type('hubname', 'Home');
        page.type('username', 'abc');
        await page.click('#saveHubs');
        assert.match(page.get('.hub-status').textContent, /only contain digits/);
        assert.equal(page.stored.myenergiHubs, undefined);
    });

    it('saves nothing when myenergi refuses the key', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        page.answers['/login/'] = { result: 'error' };
        page.type('password', 'wrong');
        await page.click('#saveHubs');
        assert.equal(page.stored.myenergiHubs[0].password, 'key');
        assert.match(page.get('#saveStatus').textContent, /Nothing was saved/);
    });

    it('fills in the hubs of an account and remembers the sign-in', async () => {
        const page = await openPage();
        page.answers['/account-hubs/'] = { result: 'ok', hubs: [{ hubName: 'My hub', serialNo: '42', apiKey: 'k' }] };
        page.get('#signInEmail').value = 'a@example.com';
        page.get('#signInPassword').value = 'p';
        await page.click('#findHubs');
        assert.equal(page.field('hubname').value, 'My_hub');
        assert.equal(page.field('username').value, '42');
        assert.deepEqual(page.stored.myenergiAccount, { email: 'a@example.com', password: 'p' });
        assert.equal(page.get('#signedInEmail').textContent, 'a@example.com');
    });

    it('shows a failed sign-in', async () => {
        const page = await openPage();
        page.answers['/account-hubs/'] = { result: 'error' };
        page.get('#signInEmail').value = 'a@example.com';
        page.get('#signInPassword').value = 'p';
        await page.click('#findHubs');
        assert.match(page.get('#signInStatus').textContent, /Failed to sign in/);
        assert.equal(page.stored.myenergiAccount, undefined);
    });

    it('signs out and keeps the hubs', async () => {
        const page = await openPage({ myenergiAccount: { email: 'a@example.com', password: 'p' }, myenergiHubs: [HUB] });
        await page.click('#signOut');
        assert.equal(page.stored.myenergiAccount, undefined);
        assert.equal(page.stored.myenergiHubs.length, 1);
    });

    it('removes a hub when the changes are saved', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        await page.click('.hub-remove');
        assert.equal(page.stored.myenergiHubs.length, 1);
        await page.click('#saveHubs');
        assert.deepEqual(page.stored.myenergiHubs, []);
    });

    it('keeps a saved hub closed until it is clicked', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        assert.equal(page.get('.hub-body').hidden, true);
        assert.equal(page.get('.hub-sub').textContent, '12345678 · every 60 s');
        await page.click('.hub-head');
        assert.equal(page.get('.hub-body').hidden, false);
    });

    it('opens and marks a hub with an error', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        page.answers['/login/'] = { result: 'error' };
        await page.click('#saveHubs');
        assert.equal(page.get('.hub-body').hidden, false);
        assert.ok(page.get('.hub-card').classList.contains('has-error'));
        assert.match(page.get('.hub-sub').textContent, /did not accept/);
    });

    it('shows a diagnostics report', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        page.answers['/diagnostics/'] = { appVersion: '1.2.3' };
        assert.equal(page.get('#report').hidden, true);
        await page.click('#createReport');
        assert.equal(page.get('#report').hidden, false);
        assert.match(page.get('#report').value, /"appVersion": "1.2.3"/);
    });

    it('shows and hides the API key', async () => {
        const page = await openPage({ myenergiHubs: [HUB] });
        await page.click('.key-show');
        assert.equal(page.field('password').type, 'text');
        await page.click('.key-show');
        assert.equal(page.field('password').type, 'password');
    });
});
