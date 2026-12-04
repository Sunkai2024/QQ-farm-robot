'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const game = require('../qqfarm');
const { createRanch, services, selectHighestCub, selectRanchSaleItems } = require('../ranch');
const capture = require('./fixtures').ranchFrames(game);
const bytes = file => Buffer.from(capture.find(frame => frame.file === file).bodyHex, 'hex');

test('decodes synthetic ranch details and feed machine data', () => {
    const reply = game.pbDecode('RanchDetailReply', bytes('324 - reply.bin'));
    assert.equal(reply.ranches.length, 2);
    assert.deepEqual(reply.ranches.map(r => r.id), [10001, 10003]);
    assert.deepEqual(reply.ranches.map(r => r.animals.length), [5, 3]);
    assert.equal(reply.ranches[0].animals[0].animal_id, 60006);
    assert.equal(reply.ranches[1].type, 2);
    const facility = game.pbDecode('RanchFacilityReply', bytes('288 - reply.bin'));
    assert.equal(facility.info.id, 10002);
    assert.equal(facility.info.feed_machine.count, 400);
    assert.equal(facility.info.feed_machine.is_owner, 1);
});

test('matches specified feeding, harvest and detail request bytes', () => {
    for (const [file, schema] of [['292 - send.bin', 'RanchFeedReq'], ['311 - send.bin', 'RanchHarvestReq'], ['323 - send.bin', 'RanchDetailReq']]) {
        const buffer = bytes(file);
        // Empty packed ID lists have no semantic effect; the existing encoder omits them.
        const decoded = game.pbDecode(schema, buffer);
        if (decoded.ranch_ids?.length === 0) delete decoded.ranch_ids;
        assert.deepEqual(game.pbDecode(schema, game.pbEncode(schema, decoded)), decoded);
    }
    assert(game.pbEncode('RanchFeedReq', { animals: [{ ranch_id: 10003 }], bucket_type: 2 }).equals(bytes('292 - send.bin')));
});

test('scene bag distinguishes cubs from produce and adult animals', () => {
    const bag = game.pbDecode('RanchInventoryReply', bytes('273 - reply.bin'));
    const cubs = bag.items.filter(item => item.tab === 6);
    assert.deepEqual(cubs.map(item => item.id), [75001]);
    assert(bag.items.some(item => item.id === 2060006 && item.tab === 5));
    assert(bag.items.some(item => item.id === 1060006 && item.tab === 5));
});

test('synthetic scene bag sale selection excludes cubs, feed, items and premium-currency sales', () => {
    const bag = game.pbDecode('RanchInventoryReply', bytes('273 - reply.bin'));
    const selected = selectRanchSaleItems(bag.items);
    assert(selected.length > 10);
    assert(selected.some(item => item.id === 1060006));
    assert(selected.some(item => item.id === 2060006));
    assert(!selected.some(item => [7001, 7002, 75001, 80021, 80022, 1065002, 2065006].includes(item.id)));
    assert(selected.every(item => bag.items.find(source => source.uid === item.uid).tab === 5));
});

test('selection preserves stacks and rejects invalid quantities, UIDs or unpriced items', () => {
    const base = { id: 1060006, tab: 5, uid: 1, count: 10, sale: { value: { id: 1007, count: 20 } } };
    const items = [base, base, { ...base, uid: 2, count: 5 }, { ...base, uid: 3, tab: 6 },
        { ...base, uid: 0 }, { ...base, uid: 4, count: 0 }, { ...base, uid: 5, sale: {} }];
    assert.deepEqual(selectRanchSaleItems(items), [{ id: 1060006, count: 10, uid: 1 }, { id: 1060006, count: 5, uid: 2 }]);
});

test('sale sends individual UIDs and records only confirmed quantities and currency', async () => {
    const base = { id: 1060006, tab: 5, sale: { value: { id: 1007, count: 10 } } };
    const state = { stats: {} }, messages = [];
    let batches = 0;
    const c = { loggedIn: true, tag: () => 'sale-test', call: async (service, method, body) => {
        if (method === 'GetBag') return { body: game.pbEncode('RanchInventoryReply', {
            items: Array.from({ length: 16 }, (_, i) => ({ ...base, uid: i + 1, count: 2 })),
        }) };
        assert.equal(method, 'Sell');
        const request = game.pbDecode('SellReq', body);
        assert(request.items.length <= 15);
        assert(request.items.every(item => item.uid > 0 && item.count === 2));
        batches++;
        return { body: game.pbEncode('SellReply', { sell_items: [request.items[0], request.items[0]],
            get_items: [{ id: 1007, count: 20 }, { id: 1001, count: 3 }] }) };
    } };
    const ranch = createRanch({ ...game, gap: async () => {}, log: msg => messages.push(msg) });
    assert.deepEqual(await ranch.sellProducts(c, state), { sold: 4, earned: { 1001: 6, 1007: 40 } });
    assert.equal(batches, 2);
    assert.equal(state.stats.soldStacks, 2);
    assert.equal(state.stats.soldItems, 4);
    assert.equal(state.stats.saleGold, 6);
    assert.equal(state.stats.saleRanchCoins, 40);
    assert(messages.some(msg => msg.includes('出售仅确认')));
});

async function harness(run, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-ranch-'));
    const messages = [], calls = [];
    const ranches = [
        { id: 10001, type: 1, capacity: 2, animals: [{ instance_id: 1, animal_id: 60006, can_harvest: 1 }], shelves: [], hazards: [] },
        { id: 10003, type: 2, capacity: 1, animals: [{ instance_id: 2, animal_id: 70002, can_feed: 1, grass_blocked: 1 }], shelves: [{ slot: 1, can_collect: 1 }], hazards: [{ id: 1 }] },
    ];
    let grass = 0;
    const c = { user: { gid: 900000001 }, loggedIn: true, closedByUser: false, tag: () => 'test' };
    const reply = (schema, data) => ({ body: game.pbEncode(schema, data) });
    c.call = async (service, method, body) => {
        calls.push({ service, method, body });
        if (method === 'PlayerSceneLogin') {
            assert([1, 2].includes(game.pbDecode('RanchSceneReq', body).scene_id));
            return reply('Empty', {});
        }
        if (options.failRead && method === 'GetRanchDetail') throw new Error('offline');
        if (method === 'GetRanchDetail') return reply('RanchDetailReply', { ranches });
        if (method === 'AllLands') return reply('LandsReply', { lands: [{ id: 1, unlocked: 1 }] });
        if (method === 'HarvestRanch') {
            const req = game.pbDecode('RanchHarvestReq', body);
            assert(!('host_gid' in req));
            if (req.operation === 3) {
                assert.deepEqual(req.ranch_ids, [10001]);
                if (!options.unconfirmedHarvest) ranches[0].animals = [];
            } else {
                assert.equal(req.operation, 2);
                assert.deepEqual(req.ranch_ids, [10003]);
                ranches[1].shelves = [];
            }
            return reply('RanchDetailReply', { ranches });
        }
        if (method === 'GetBag') return reply('RanchInventoryReply', {
            items: [...(options.buy && !options.highest ? [] : [{ id: 60006, tab: 6, count: 2 }]), { id: 2060006, tab: 5, count: 99 }], currencies: [{ id: 1001, count: 1000000 }],
        });
        if (method === 'ShopInfo') return reply('RanchShopReply', { goods: options.buy ? [
            { id: 1, animal_id: 60006, unlocked: 1, price: 60000, count: 1, conditions: [{ type: 3, value: 17 }] },
            { id: 2, animal_id: 99999, unlocked: 1, price: 1, count: 1, conditions: [{ type: 3, value: 99 }] },
            ...(options.highest ? [{ id: 3, animal_id: 60007, unlocked: 1, price: 8000, count: 1, conditions: [{ type: 3, value: 25 }] }] : []),
        ] : [] });
        if (method === 'BuyGoods') {
            const req = game.pbDecode('BuyGoodsReq', body);
            assert.deepEqual(req, options.highest ? { goods_id: 3, num: 2, price: 8000 } : { goods_id: 1, num: 1, price: 60000 });
            return reply('BuyGoodsReply', { get_items: options.unconfirmedBuy ? [] : [{ id: options.highest ? 60007 : 60006, count: req.num }], cost_items: [{ id: 1001, count: req.num * req.price }] });
        }
        if (method === 'PlaceAnimal') {
            const req = game.pbDecode('RanchPlaceReq', body);
            assert(req.items.every(item => item.ranch_id === 10001 && item.animal_id === (options.highest ? 60007 : 60006)));
            if (!options.unconfirmedPlace) req.items.forEach((item, i) => ranches[0].animals.push({ animal_id: item.animal_id, instance_id: i + 3 }));
            return reply('RanchDetailReply', { ranches });
        }
        if (method === 'CleanAllRanch') {
            assert.equal(service, services.ranch);
            assert.deepEqual(game.pbDecode('RanchDetailReq', body).ranch_ids, [10003]);
            ranches[1].hazards = [];
            return reply('Empty', {});
        }
        if (method === 'FeedAnimal') {
            const req = game.pbDecode('RanchFeedReq', body);
            assert.equal(req.bucket_type, 2);
            assert.deepEqual(req.animals, [{ ranch_id: 10003, animal_id: 2 }]);
            ranches[1].animals[0].grass_blocked = 0;
            return reply('RanchDetailReply', { ranches });
        }
        if (method === 'GetBuildingList') return reply('RanchBuildingsReply', {});
        if (method === 'GetFacilityDetail') return reply('RanchFacilityReply', {
            info: { id: 10002, feed_machine: { count: grass, is_owner: 1, status: grass ? 3 : 1 } },
        });
        if (method === 'AddFeed') {
            const req = game.pbDecode('RanchAddFeedReq', body);
            assert(!req.use_gold);
            assert.equal(req.count, 10);
            grass = 10;
            return reply('Empty', {});
        }
        if (method === 'TaskInfo') return reply('RanchTaskReply', { task_info: { tasks: [
            { id: 12, task_type: 5, is_unlocked: 1, progress: 1, total_progress: 1 },
            { id: 13, task_type: 2, is_unlocked: 1, progress: 1, total_progress: 1 },
        ] } });
        if (method === 'ClaimTaskReward') {
            assert.equal(game.pbDecode('ClaimTaskReq', body).id, 12);
            return reply('ClaimTaskReply', {});
        }
        throw new Error('Unexpected method ' + method);
    };
    const ranch = createRanch({ ...game, stateDir: () => dir, gap: async () => {}, log: text => messages.push(text) });
    try { await run({ c, ranch, ranches, calls, dir, messages }); }
    finally { fs.rmSync(dir, { recursive: true }); }
}

test('manages only own ranch: verified harvesting, bag cub placement, feeding and tasks', async () => {
    await harness(async ({ c, ranch, dir, calls }) => {
        const state = await ranch.cycle(c);
        assert.equal(state.stats.animalsHarvested, 1);
        assert.equal(state.stats.shelvesHarvested, 1);
        assert.equal(state.stats.placed, 2);
        assert.equal(state.stats.fed, 1);
        assert.equal(state.stats.grassAdded, 10);
        assert.equal(state.stats.tasks, 1);
        assert(!calls.some(call => ['UpgradeBuilding', 'Sell', 'BuyGoods'].includes(call.method)));
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ranch-900000001.json'))).latest.length, 2);
    });
});

test('does not count harvesting or placement when refresh has no confirmed state change', async () => {
    await harness(async ({ c, ranch }) => {
        const state = await ranch.cycle(c);
        assert.equal(state.stats.animalsHarvested, 0);
        assert.equal(state.stats.placed, 0);
    }, { unconfirmedHarvest: true, unconfirmedPlace: true });
});

test('buys a compatible ranked species within the per-cycle gold budget', async () => {
    await harness(async ({ c, ranch, calls }) => {
        const state = await ranch.cycle(c);
        assert.equal(state.stats.cubPurchases, 1);
        assert.equal(state.stats.placed, 1);
        assert.equal(calls.filter(call => call.method === 'BuyGoods').length, 1);
    }, { buy: true });
});

test('chooses by unlock level over price, excluding locked, sold-out and incompatible cubs', () => {
    const good = (id, animal_id, level, price, extra = {}) => ({ id, animal_id, unlocked: 1, price, conditions: [{ type: 3, value: level }], ...extra });
    const goods = [
        good(1, 60006, 17, 20000), good(2, 60007, 25, 8000),
        good(3, 60008, 27, 15000, { unlocked: 0 }), good(4, 60009, 29, 16000, { limit: 1, bought: 1 }),
        good(5, 70002, 23, 10000), good(6, 99999, 99, 1),
    ];
    assert.equal(selectHighestCub({ type: 1 }, goods).animal_id, 60007);
    assert.equal(selectHighestCub({ type: 2 }, goods).animal_id, 70002);
    assert.equal(selectHighestCub({ type: 3 }, goods), undefined);
    assert.equal(selectHighestCub({ type: 1 }, [{ id: 7, animal_id: 60010, unlocked: 1, price: 20 }]), undefined);
});

test('synthetic shop catalog selects the highest unlocked poultry and livestock cubs', () => {
    const liveRead = require('./fixtures').ranchShop(game);
    const goods = game.pbDecode('RanchShopReply', Buffer.from(liveRead.cubShopHex, 'hex')).goods;
    assert.equal(selectHighestCub({ type: 1 }, goods).animal_id, 60007);
    assert.equal(selectHighestCub({ type: 2 }, goods).animal_id, 70002);
});

test('purchases the highest eligible cub before consuming lower-level bag cubs', async () => {
    await harness(async ({ c, ranch, calls, ranches }) => {
        const state = await ranch.cycle(c);
        assert.equal(state.stats.cubPurchases, 2);
        assert.equal(state.stats.placed, 2);
        assert(ranches[0].animals.every(animal => animal.animal_id === 60007));
        assert.equal(calls.filter(call => call.method === 'BuyGoods').length, 1);
    }, { buy: true, highest: true });
});

test('unconfirmed purchases do not lead to placement', async () => {
    await harness(async ({ c, ranch, calls }) => {
        const state = await ranch.cycle(c);
        assert(!state.stats.placed);
        assert(!calls.some(call => call.method === 'PlaceAnimal'));
    }, { buy: true, unconfirmedBuy: true });
});

test('repeated ranch read failure backs off without throwing into the farm loop', async () => {
    await harness(async ({ c, ranch, calls }) => {
        await ranch.cycle(c);
        await ranch.cycle(c);
        const state = await ranch.cycle(c);
        assert.equal(state.failures, 3);
        assert(state.cooldownUntil > Date.now());
        const count = calls.length;
        await ranch.cycle(c);
        assert.equal(calls.length, count);
    }, { failRead: true });
});

test('refuses game requests when the account is disconnected', async () => {
    const ranch = createRanch(game);
    await assert.rejects(ranch.read({ loggedIn: false }), /未就绪/);
});

test('current-session hook runs ranch work before own-farm reads and restores the farm scene', async () => {
    await harness(async ({ c, ranch, calls }) => {
        assert.equal(ranch.installOnFarmCalls(c), true);
        assert.equal(ranch.installOnFarmCalls(c), false);
        const request = game.pbEncode('AllLandsReq', {});
        await c.call('gamepb.plantpb.PlantService', 'AllLands', request);
        assert.equal(calls.at(-1).method, 'AllLands');
        assert.equal(calls.at(-2).method, 'PlayerSceneLogin');
        assert.equal(game.pbDecode('RanchSceneReq', calls.at(-2).body).scene_id, 1);
        assert.equal(c.ranchBusy, false);
        const detailCount = calls.filter(call => call.method === 'GetRanchDetail').length;
        await c.call('gamepb.plantpb.PlantService', 'AllLands', request);
        assert.equal(calls.filter(call => call.method === 'GetRanchDetail').length, detailCount);
    });
});
