'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.QQFARM_DELAY = '0';
const { pbEncode, pbDecode, pickSeedsFromBag, plantLands } = require('../qqfarm');

test('approved unlisted seeds take priority over known bag seeds', () => {
    const seeds = pickSeedsFromBag(new Map([[20072, 3], [20307, 72], [99999, 4], [20308, 0]]));
    assert.deepEqual(seeds.map(seed => seed.seedId), [20307, 20072]);
    assert.equal(seeds[0].count, 72);
    assert.equal(pickSeedsFromBag(new Map([[20307, 0]])).length, 0);
});

test('plants approved seed IDs directly without purchases and consumes one per empty land', async () => {
    const planted = [];
    const client = {
        stats: { plant: 0 }, tag: () => 'seed-test',
        call: async (service, method, body) => {
            if (method === 'Bag') return { body: pbEncode('BagReply', { item_bag: { items: [{ id: 20307, count: 72 }] } }) };
            assert.equal(method, 'Plant');
            const request = pbDecode('PlantReq', body);
            assert.equal(request.items[0].seed_id, 20307);
            planted.push(...request.items[0].land_ids);
            return { body: Buffer.alloc(0) };
        },
    };
    assert.deepEqual(await plantLands(client, [5, 6, 7]), { count: 3, ids: [5, 6, 7] });
    assert.deepEqual(planted, [5, 6, 7]);
    assert.equal(client.stats.plant, 3);
});

test('rejected unlisted seed is tried once per round without buying replacements', async () => {
    let attempts = 0;
    const client = {
        stats: { plant: 0 }, tag: () => 'seed-test',
        call: async (service, method) => {
            if (method === 'Bag') return { body: pbEncode('BagReply', { item_bag: { items: [{ id: 20307, count: 72 }] } }) };
            assert.equal(method, 'Plant');
            attempts++;
            throw new Error('seed cannot be planted on this land');
        },
    };
    assert.deepEqual(await plantLands(client, [5, 6, 7]), { count: 0, ids: [] });
    assert.equal(attempts, 1);
});

test('uses known bag seeds once the approved seeds are exhausted', async () => {
    const used = [];
    const client = {
        stats: { plant: 0 }, tag: () => 'seed-test',
        call: async (service, method, body) => {
            if (method === 'Bag') return { body: pbEncode('BagReply', { item_bag: { items: [{ id: 20307, count: 1 }, { id: 20072, count: 2 }] } }) };
            assert.equal(method, 'Plant');
            used.push(pbDecode('PlantReq', body).items[0].seed_id);
            return { body: Buffer.alloc(0) };
        },
    };
    assert.equal((await plantLands(client, [1, 2, 3])).count, 3);
    assert.deepEqual(used, [20307, 20072, 20072]);
});
