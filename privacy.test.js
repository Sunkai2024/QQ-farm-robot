'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { CFG, redactSensitive, loadFriendGids } = require('../qqfarm');

test('redacts configured secrets, query credentials, JSON tokens and raw hex tokens', () => {
    const old = { urls: CFG.urls, bark: CFG.bark };
    try {
        CFG.urls = 'wss://example.invalid/ws?code=fictional-login&openid=fictional-id';
        CFG.bark = 'fictional-push-key';
        for (const sample of [CFG.urls, 'fictional-login', 'fictional-id', CFG.bark,
            'wss://example.invalid/?ticket=unknown-secret&ver=1',
            '{"session_token":"unknown-secret"}', 'a'.repeat(32)]) {
            const redacted = redactSensitive(sample);
            assert(redacted.includes('[REDACTED]'));
            for (const secret of ['fictional-login', 'fictional-id', 'fictional-push-key', 'unknown-secret', 'a'.repeat(32)]) {
                assert(!redacted.includes(secret));
            }
        }
        assert.equal(redactSensitive('error code=400; harvested 12'), 'error code=400; harvested 12');
    } finally { Object.assign(CFG, old); }
});

test('an unconfigured installation has no built-in friends and writes no list', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-private-test-'));
    const previous = CFG.stateDir, env = process.env.QQFARM_FRIEND_GIDS;
    try {
        CFG.stateDir = dir;
        delete process.env.QQFARM_FRIEND_GIDS;
        assert.deepEqual(loadFriendGids({ user: { gid: 900000001 } }), []);
        assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
        CFG.stateDir = previous;
        if (env === undefined) delete process.env.QQFARM_FRIEND_GIDS;
        else process.env.QQFARM_FRIEND_GIDS = env;
        fs.rmSync(dir, { recursive: true });
    }
});

test('explicit environment wins over the selected env file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-env-test-'));
    try {
        const envFile = path.join(dir, 'config.env');
        fs.writeFileSync(envFile, 'QQFARM_MODE=once\nQQFARM_FRIEND_TICK=777\n');
        const result = spawnSync(process.execPath, ['-e', `
            const { CFG } = require(${JSON.stringify(path.join(__dirname, '../qqfarm'))});
            if (CFG.mode !== 'loop' || CFG.friendTick !== 777) process.exit(1);
        `], { env: { ...process.env, QQFARM_NO_ENV_FILE: '0', QQFARM_ENV_FILE: envFile, QQFARM_MODE: 'loop' }, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
    } finally { fs.rmSync(dir, { recursive: true }); }
});

test('missing proprietary runtime produces an actionable offline error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-wasm-test-'));
    const previous = process.env.QQFARM_WASM_FILE;
    try {
        process.env.QQFARM_WASM_FILE = path.join(dir, 'missing.wasm');
        const { initCrypto } = require('../qqfarm');
        await assert.rejects(initCrypto(), /QQFARM_WASM_FILE/);
    } finally {
        if (previous === undefined) delete process.env.QQFARM_WASM_FILE;
        else process.env.QQFARM_WASM_FILE = previous;
        fs.rmSync(dir, { recursive: true });
    }
});
