'use strict';
process.env.QQFARM_NO_ENV_FILE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.QQFARM_DELAY = '0';
const game = require('../qqfarm');
const { CFG, pbEncode, pbDecode, queryFriendStatuses, selectStealableFriends, loadFriendGids, doFriends } = game;
const gids = Array.from({ length: 114 }, (_, index) => 2000000000 + index);

function client() {
    return {
        user: { gid: 900000001 }, sessionToken: 'test-token', closedByUser: false,
        stats: { friends: 0, steal: 0, help: 0, bad: 0 },
        serverNowSec: () => 1000, tag: () => 'test',
    };
}

test('queries all 114 IDs in batches, discarding duplicates and unsolicited IDs', async () => {
    const c = client();
    const batches = [];
    c.call = async (service, method, body) => {
        assert.equal(method, 'GetGameFriends');
        const req = pbDecode('GameFriendsReq', body);
        assert.equal(req.flag, 1);
        batches.push(req.gids);
        const friends = req.gids.map(gid => ({ gid, plant: { steal_plant_num: 1 } }));
        return { body: pbEncode('FriendsReply', { game_friends: [...friends, friends[0], { gid: c.user.gid }] }) };
    };
    const result = await queryFriendStatuses(c, gids);
    assert.deepEqual(batches.map(batch => batch.length), [50, 50, 14]);
    assert.deepEqual(result.map(friend => friend.gid), gids);
});

test('one failed status batch does not lose other batches or reuse old states', async () => {
    const c = client();
    let calls = 0;
    c.call = async (service, method, body) => {
        if (++calls === 2) throw new Error('simulated batch failure');
        const req = pbDecode('GameFriendsReq', body);
        return { body: pbEncode('FriendsReply', { game_friends: req.gids.map(gid => ({ gid })) }) };
    };
    const result = await queryFriendStatuses(c, gids);
    assert.deepEqual(result.map(friend => friend.gid), [...gids.slice(0, 50), ...gids.slice(100)]);
    c.call = async () => { throw new Error('offline'); };
    assert.deepEqual(await queryFriendStatuses(c, gids.slice(0, 1)), []);
});

test('only stealable or already ripe summaries qualify; help and future timers do not', () => {
    const ids = gids.slice(0, 6);
    const friends = [
        { gid: ids[0], plant: { dry_num: 5, weed_num: 2, insect_num: 3, dry_time_sec: 1 } },
        { gid: ids[1], plant: { steal_plant_num: 2 } },
        { gid: ids[2], plant: { ripe_time_sec: 1001 } },
        { gid: ids[3], plant: { ripe_time_sec: 1000 } },
        { gid: ids[4], plant: { ripe_time_sec: 0 } },
    ];
    assert.deepEqual(selectStealableFriends(ids, friends, 1000, 0, 30).picked.map(friend => friend.gid), [ids[1], ids[3]]);
});

test('mature friend selection rotates so more than 30 candidates receive visits', () => {
    const ids = gids.slice(0, 65);
    const friends = ids.map(gid => ({ gid, plant: { steal_plant_num: 1 } }));
    const first = selectStealableFriends(ids, friends, 1000, 0, 30);
    const second = selectStealableFriends(ids, friends, 1000, first.nextCursor, 30);
    const third = selectStealableFriends(ids, friends, 1000, second.nextCursor, 30);
    assert.equal(first.picked.length, 30);
    assert.equal(new Set([...first.picked, ...second.picked, ...third.picked].map(friend => friend.gid)).size, 65);
    assert.deepEqual(selectStealableFriends([], [], 1000, 0, 30).picked, []);
    assert.equal(selectStealableFriends(ids, friends, 1000, 0, 0).picked.length, 0);
});

test('uses the account list, deduplicates and excludes self, respecting an empty list', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-friends-test-'));
    const previous = CFG.stateDir;
    CFG.stateDir = tmp;
    try {
        fs.writeFileSync(path.join(tmp, 'friend-gids.json'), JSON.stringify([999]));
        const file = path.join(tmp, 'friend-gids-900000001.json');
        fs.writeFileSync(file, JSON.stringify([gids[0], gids[0], 900000001, -1]));
        assert.deepEqual(loadFriendGids(client()), [gids[0]]);
        fs.writeFileSync(file, '[]');
        assert.deepEqual(loadFriendGids(client()), []);
    } finally {
        CFG.stateDir = previous;
        fs.rmSync(tmp, { recursive: true });
    }
});

async function runPatrol(canOperate, stealLimit) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-patrol-test-'));
    const previous = CFG.stateDir;
    CFG.stateDir = tmp;
    const c = client();
    const calls = [];
    fs.writeFileSync(path.join(tmp, 'friend-gids-900000001.json'), JSON.stringify(gids));
    c.call = async (service, method, body) => {
        calls.push(method);
        if (method === 'GetGameFriends') {
            const req = pbDecode('GameFriendsReq', body);
            return { body: pbEncode('FriendsReply', { game_friends: req.gids.map(gid => ({
                gid, plant: gid === gids[100] ? { steal_plant_num: 1 } : { dry_num: 3, weed_num: 2, insect_num: 1 },
            })) }) };
        }
        if (method === 'Bag') return { body: pbEncode('BagReply', { item_bag: { items: [] } }) };
        if (method === 'Enter') {
            assert.equal(pbDecode('EnterReq2', body).host_gid, gids[100]);
            assert.equal(calls.filter(name => name === 'GetGameFriends').length, 3);
            return { body: pbEncode('EnterReply', { basic: { gid: gids[100] }, lands: [
                { id: 1, unlocked: 1, plant: { id: 20002, stealable: 1, left_fruit_num: 5, phases: [{ phase: 6, begin_time: 1 }] } },
                { id: 2, unlocked: 1, plant: { id: 20002, dry_num: 2, weed_owners: [1], insect_owners: [1], phases: [{ phase: 3, begin_time: 1 }] } },
            ] }) };
        } else if (method === 'CheckCanOperate') {
            return { body: pbEncode('CheckCanOperateReply', { can_operate: canOperate, can_steal_num: stealLimit }) };
        } else if (method === 'Harvest') {
            const req = pbDecode('HarvestReq', body);
            assert.deepEqual(req.land_ids, [1]);
            assert.equal(req.host_gid, gids[100]);
        } else {
            assert(['Enter', 'Leave'].includes(method), `Unexpected operation: ${method}`);
        }
        return { body: Buffer.alloc(0) };
    };
    try {
        await doFriends(c);
        assert.equal(c.stats.help, 0);
        assert.equal(c.stats.bad, 0);
        assert.equal(c.stats.friends, 1);
        assert.equal(calls.at(-1), canOperate && stealLimit > 0 && CFG.autoSell ? 'Bag' : 'Leave');
        assert.equal(c.stats.steal, canOperate && stealLimit > 0 ? 1 : 0);
        return calls;
    } finally {
        CFG.stateDir = previous;
        fs.rmSync(tmp, { recursive: true });
    }
}

test('full patrol queries everyone first, visits only ripe friends and never performs help', async () => {
    const calls = await runPatrol(1, 1);
    assert.equal(calls.filter(name => name === 'Harvest').length, 1);
    assert(!calls.includes('AllLands'));
    assert.equal(calls.at(-1), 'Bag');
});

test('does not harvest when the gateway reports zero remaining steals', async () => {
    const calls = await runPatrol(1, 0);
    assert(!calls.includes('Harvest'));
});

test('does not harvest when the gateway disallows operation', async () => {
    const calls = await runPatrol(0, 2);
    assert(!calls.includes('Harvest'));
});

test('synthetic status responses can be decoded and filtered for ripe candidates', () => {
    const records = require('./fixtures').friendFrames(game);
    const frames = records.filter(record => record.file.includes('reply') && record.meta.method_name === 'GetGameFriends');
    const map = new Map();
    for (const frame of frames) {
        const reply = pbDecode('FriendsReply', Buffer.from(frame.bodyHex, 'hex'));
        for (const friend of reply.game_friends) map.set(friend.gid, friend);
    }
    const ids = [...map.keys()];
    const result = selectStealableFriends(ids, [...map.values()], 1000, 0, 30);
    assert.equal(map.size, 113);
    assert(result.eligible.length > 0);
    assert(result.picked.every(friend => friend.plant.steal_plant_num > 0));
});

test('synthetic Enter contains the target farm while AllLands returns a different farm', () => {
    const diagnostic = require('./fixtures').diagnostic(game);
    const enterFrame = diagnostic.captured.find(frame => frame.method === 'Enter');
    const allLandsFrame = diagnostic.captured.find(frame => frame.method === 'AllLands');
    const enter = pbDecode('EnterReply', Buffer.from(enterFrame.responseHex, 'hex'));
    const request = pbDecode('EnterReq2', Buffer.from(enterFrame.requestHex, 'hex'));
    const ownLands = pbDecode('LandsReply', Buffer.from(allLandsFrame.responseHex, 'hex')).lands;
    assert.equal(enter.basic.gid, request.host_gid);
    assert.equal(enter.lands.length, 24);
    assert.notEqual(enter.lands[0].plant.name, ownLands[0].plant.name);
    assert(diagnostic.captured.filter(frame => frame.method === 'Enter').some(frame => {
        const reply = pbDecode('EnterReply', Buffer.from(frame.responseHex, 'hex'));
        return reply.lands.some(land => land.plant?.stealable && land.plant.phases.some(phase => phase.phase === 6 && phase.begin_time <= diagnostic.serverNowSec));
    }));
});

