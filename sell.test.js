'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
process.env.QQFARM_DELAY = '0';
const game = require('../qqfarm');
const { pbEncode, pbDecode, sellFruits } = game;
const records = require('./fixtures').saleFrames(game);
const frame = name => Buffer.from(records.find(record => record.file === name).bodyHex, 'hex');

function client(items, sell) {
    return {
        stats: { sell: 0, sellGold: 0 }, tag: () => 'sale-test',
        call: async (service, method, body) => {
            if (method === 'Bag') return { body: pbEncode('BagReply', { item_bag: { items } }) };
            assert.equal(method, 'Sell');
            const request = pbDecode('SellReq', body);
            return { body: pbEncode('SellReply', await sell(request.items)) };
        },
    };
}

test('matches the synthetic request bytes including every stack UID', () => {
    const body = frame('105 - send.bin');
    const request = pbDecode('SellReq', body);
    assert.equal(request.items.length, 22);
    assert(request.items.every(item => item.uid > 0));
    assert(pbEncode('SellReq', request).equals(body));
});

test('sells synthetic stacks individually, preserving duplicates and seeds', async () => {
    const bag = pbDecode('BagReply', frame('104 - reply.bin')).item_bag.items;
    const actual = pbDecode('SellReq', frame('105 - send.bin')).items;
    const seen = [];
    const c = client(bag, async items => {
        assert(items.length <= 15);
        for (const item of items) {
            assert(bag.some(source => source.id === item.id && source.uid === item.uid && source.count === item.count));
            assert.notEqual(item.id, 20307);
        }
        seen.push(...items);
        return { sell_items: items, get_items: [{ id: 1001, count: 100 }] };
    });
    const sold = await sellFruits(c);
    assert.equal(sold, seen.length);
    assert.equal(c.stats.sell, seen.length);
    assert(c.stats.sellGold > 0);
    assert(actual.every(item => seen.some(sent => item.uid === sent.uid && item.id === sent.id && item.count === sent.count)));
    assert(seen.filter(item => item.id === 40307).length > 1);
});

test('only confirmed sold stacks count as success, even with an empty or partial response', async () => {
    const items = [{ id: 40307, count: 10, uid: 1 }, { id: 40307, count: 20, uid: 2 }];
    const c = client(items, async () => ({ sell_items: [items[0], items[0], { ...items[1], uid: 99 }], get_items: [{ id: 1001, count: 75 }] }));
    assert.equal(await sellFruits(c), 1);
    assert.equal(c.stats.sell, 1);
    assert.equal(c.stats.sellGold, 75);
    const empty = client(items, async () => ({}));
    assert.equal(await sellFruits(empty), 0);
    assert.equal(empty.stats.sell, 0);
});

test('skips unknown items, seeds, invalid UIDs and duplicate stack entries', async () => {
    const good = { id: 40307, count: 8, uid: 123 };
    const c = client([good, good, { id: 40307, count: 10 }, { id: 20307, count: 72, uid: 124 },
        { id: 9999999, count: 3, uid: 125 }, { id: 40307, count: 0, uid: 126 }], async items => {
        assert.deepEqual(items, [good]);
        return { sell_items: items };
    });
    assert.equal(await sellFruits(c), 1);
});

test('a failed sale batch does not count as sold and later batches can succeed', async () => {
    const items = Array.from({ length: 16 }, (_, i) => ({ id: 40307, count: 1, uid: i + 1 }));
    let calls = 0;
    const c = client(items, async batch => {
        if (++calls === 1) throw new Error('simulated rejection');
        return { sell_items: batch, get_items: [{ id: 1001, count: 30 }] };
    });
    assert.equal(await sellFruits(c), 1);
    assert.equal(c.stats.sellGold, 30);
});

test('the synthetic response confirms quantity and actual gold received', () => {
    const response = pbDecode('SellReply', frame('106 - reply.bin'));
    assert.equal(response.sell_items.length, 22);
    assert.equal(response.sell_items.reduce((sum, item) => sum + item.count, 0), 220);
    assert.equal(response.get_items.find(item => item.id === 1001).count, 22000);
});
