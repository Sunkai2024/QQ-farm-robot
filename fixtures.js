'use strict';

// All identities, quantities and wire payloads here are generated from fictional data.
function record(game, file, schema, value, method) {
    return { file, meta: { method_name: method }, bodyHex: game.pbEncode(schema, value).toString('hex') };
}

exports.friendFrames = game => [record(game, 'synthetic-reply', 'FriendsReply', {
    game_friends: Array.from({ length: 113 }, (_, index) => ({
        gid: 900010000 + index, name: `Test friend ${index}`,
        plant: { steal_plant_num: index % 3 === 0 ? 2 : 0 },
    })),
}, 'GetGameFriends')];

exports.diagnostic = game => {
    const lands = name => Array.from({ length: 24 }, (_, i) => ({
        id: i + 1, unlocked: 1,
        plant: { id: 20002, name, stealable: 1, left_fruit_num: 5, phases: [{ phase: 6, begin_time: 100 }] },
    }));
    return { serverNowSec: 1000, captured: [
        { method: 'Enter', requestHex: game.pbEncode('EnterReq2', { host_gid: 900010001 }).toString('hex'),
            responseHex: game.pbEncode('EnterReply', { basic: { gid: 900010001, name: 'Test friend' }, lands: lands('Test crop A') }).toString('hex') },
        { method: 'AllLands', responseHex: game.pbEncode('LandsReply', { lands: lands('Test crop B') }).toString('hex') },
    ] };
};

exports.saleFrames = game => {
    const items = Array.from({ length: 22 }, (_, i) => ({ id: 40307, uid: i + 1, count: 10 }));
    return [
        record(game, '104 - reply.bin', 'BagReply', { item_bag: { items: [...items, { id: 20307, uid: 100, count: 7 }] } }),
        record(game, '105 - send.bin', 'SellReq', { items }),
        record(game, '106 - reply.bin', 'SellReply', { sell_items: items, get_items: [{ id: 1001, count: 22000 }] }),
    ];
};

exports.ranchFrames = game => {
    const items = Array.from({ length: 12 }, (_, i) => ({
        id: i < 6 ? 1060006 : 2060006, uid: i + 1, count: 10, tab: 5,
        sale: { value: { id: 1007, count: 20 } },
    }));
    for (const [i, id] of [7001, 7002, 75001, 80021, 80022, 1065002, 2065006].entries()) {
        items.push({ id, uid: 100 + i, count: 10, tab: id === 75001 ? 6 : i < 5 ? 7 : 5,
            sale: { value: { id: 1008, count: 20 } } });
    }
    return [
        record(game, '324 - reply.bin', 'RanchDetailReply', { ranches: [
            { id: 10001, capacity: 5, type: 1, animals: Array.from({ length: 5 }, (_, i) => ({ animal_id: 60006, instance_id: i + 1 })) },
            { id: 10003, capacity: 3, type: 2, animals: Array.from({ length: 3 }, (_, i) => ({ animal_id: 70002, instance_id: i + 10 })) },
        ] }),
        record(game, '288 - reply.bin', 'RanchFacilityReply', { info: { id: 10002, feed_machine: { count: 400, is_owner: 1 } } }),
        // Fixed wire bytes independently pin the field tags used by the encoder.
        { file: '292 - send.bin', bodyHex: '0a0308934e1002' },
        { file: '311 - send.bin', bodyHex: '12001801' },
        { file: '323 - send.bin', bodyHex: '1200' },
        record(game, '273 - reply.bin', 'RanchInventoryReply', { items }),
    ];
};

exports.ranchShop = game => ({ cubShopHex: game.pbEncode('RanchShopReply', { goods: [
    { id: 1, animal_id: 60006, unlocked: 1, price: 20000, conditions: [{ type: 3, value: 17 }] },
    { id: 2, animal_id: 60007, unlocked: 1, price: 8000, conditions: [{ type: 3, value: 25 }] },
    { id: 3, animal_id: 60008, unlocked: 0, price: 15000, conditions: [{ type: 3, value: 27 }] },
    { id: 4, animal_id: 70002, unlocked: 1, price: 10000, conditions: [{ type: 3, value: 23 }] },
] }).toString('hex') });
