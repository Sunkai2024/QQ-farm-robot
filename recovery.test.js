'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { requireRecoveredConnection, abortStalledConnection } = require('../qqfarm');

test('exhausted reconnects reject so the account reports an error to systemd', async () => {
    const client = new EventEmitter();
    client.loggedIn = false;
    client.tag = () => 'recovery-test';
    await assert.rejects(requireRecoveredConnection(client, 1), /异常退出/);
    assert.equal(client.listenerCount('login'), 0);
    assert.equal(client.listenerCount('closed'), 0);
});

test('a recovered session continues and removes its temporary login listener', async () => {
    const client = new EventEmitter();
    client.loggedIn = false;
    client.tag = () => 'recovery-test';
    const pending = requireRecoveredConnection(client, 1000);
    client.loggedIn = true;
    client.emit('login');
    await pending;
    assert.equal(client.listenerCount('login'), 0);
});

test('an already logged in session needs no additional wait', async () => {
    await requireRecoveredConnection({ loggedIn: true });
});

test('stalled connections terminate immediately instead of waiting for a close handshake', () => {
    let terminated = 0;
    abortStalledConnection({ terminate() { terminated++; }, close() { assert.fail('graceful close used'); } });
    assert.equal(terminated, 1);
    let destroyed = 0;
    abortStalledConnection({ socket: { destroy() { destroyed++; } }, close() { assert.fail('graceful close used'); } });
    assert.equal(destroyed, 1);
    let closed = 0;
    abortStalledConnection({ close() { closed++; } });
    assert.equal(closed, 1);
    abortStalledConnection(null);
});

test('the actual account loop returns an error when reconnect attempts are exhausted', async () => {
    const sandbox = vm.createContext({
        require: require('module').createRequire(path.join(__dirname, '../qqfarm.js')), module: { exports: {} }, __dirname: path.join(__dirname, '..'), process, Buffer, console,
        setTimeout: fn => setTimeout(fn, 1), clearTimeout, setInterval, clearInterval,
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../qqfarm.js'), 'utf8'), sandbox);
    vm.runInContext(`
        FarmClient = class extends EventEmitter {
            constructor() {
                super(); this.user = { gid: 1, name: 'test', gold: 10, exp: 0, level: 1 };
                this.stats = newStats(); this.loggedIn = false; this.closedByUser = false;
            }
            async connect() { return this.user; }
            tag() { return 'test'; }
            close() { this.closedByUser = true; }
        };
        isDeadCode = () => null;
        farmCycle = async () => {};
        dailyCycle = async () => {};
        log = () => {}; logOk = () => {}; logWarn = () => {}; logErr = () => {};
        CFG.mode = 'loop'; CFG.runMinutes = 0; CFG.autoFriend = false;
        module.exports.runAccountOnce = runAccountOnce;
    `, sandbox);
    const result = await sandbox.module.exports.runAccountOnce('test-code', 1, '', '');
    assert.match(result.error, /异常退出/);
    assert.equal(result.codeDead, false);
    assert.equal(result.loginRejected, false);
});
