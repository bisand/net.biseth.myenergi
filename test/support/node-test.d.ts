// @types/node 16, which the app is built with, lacks these two hooks.
import 'node:test';

declare module 'node:test' {
    export function beforeEach(fn: () => void | Promise<void>): void;
    export function afterEach(fn: () => void | Promise<void>): void;
}
