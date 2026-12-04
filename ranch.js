/*
 * Ranch protocol and behavior reference: DeaAnchora/qq-farm-lsposed (GPL-3.0).
 * Revision b828295d456a4e4daae289aca235d48e8492f306.
 * Node.js adaptation; see THIRD_PARTY_NOTICES.md and LICENSES/GPL-3.0.txt.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const schemas = {
    RanchDetailReq: { 1: ['i', 'host_gid'], 2: ['ri', 'ranch_ids'] },
    RanchRef: { 1: ['i', 'ranch_id'], 2: ['i', 'animal_id'] },
    RanchGrass: { 1: ['i', 'amount'], 2: ['i', 'empty_at'] },
    RanchMutation: { 8: ['i', 'strokable'], 9: ['ri', 'stroked_gids'] },
    RanchAnimal: {
        1: ['i', 'ranch_id'], 2: ['i', 'slot'], 3: ['i', 'instance_id'], 4: ['i', 'animal_id'],
        5: ['i', 'stage'], 6: ['i', 'produce_count'], 7: ['i', 'can_harvest'],
        10: ['i', 'grow_at'], 11: ['i', 'produce_at'], 12: ['i', 'grass_blocked'],
        14: ['i', 'infant_at'], 15: ['i', 'producing'], 16: ['i', 'can_deliver'],
        17: ['i', 'delivery_at'], 18: ['i', 'can_feed'], 25: ['i', 'mature_at'],
        30: ['m:RanchMutation', 'mutation'],
    },
    RanchShelf: { 1: ['i', 'slot'], 3: ['i', 'remaining'], 4: ['i', 'can_collect'] },
    RanchHazard: { 1: ['i', 'id'], 2: ['i', 'owner'], 3: ['i', 'type'] },
    RanchInfo: {
        1: ['i', 'id'], 2: ['i', 'capacity'], 3: ['i', 'animal_count'],
        4: ['rm:RanchAnimal', 'animals'], 5: ['m:RanchGrass', 'grass'],
        6: ['i', 'type'], 7: ['rm:RanchShelf', 'shelves'], 8: ['rm:RanchHazard', 'hazards'],
    },
    RanchDetailReply: { 1: ['rm:RanchInfo', 'ranches'], 2: ['i', 'interval'] },
    RanchHarvestReq: {
        2: ['ri', 'ranch_ids'], 3: ['i', 'operation'], 4: ['rm:RanchRef', 'animals'], 5: ['rm:RanchRef', 'shelves'],
    },
    RanchFeedReq: { 1: ['rm:RanchRef', 'animals'], 2: ['i', 'bucket_type'] },
    RanchStrokeReq: { 1: ['i', 'host_gid'], 2: ['m:RanchRef', 'animal'] },
    RanchStrokeReply: { 3: ['i', 'triggered'], 4: ['i', 'remaining'] },
    RanchPlace: { 1: ['i', 'ranch_id'], 2: ['i', 'animal_id'], 3: ['i', 'giant_cub_id'] },
    RanchPlaceReq: { 1: ['rm:RanchPlace', 'items'] },
    RanchBuilding: { 1: ['i', 'id'], 2: ['i', 'facility_id'], 3: ['i', 'level'] },
    RanchBuildingsReply: { 1: ['rm:RanchBuilding', 'items'] },
    RanchFacilityReq: { 1: ['i', 'id'], 2: ['i', 'host_gid'] },
    RanchFeedMachine: { 1: ['i', 'count'], 2: ['i', 'rate'], 4: ['i', 'remaining_sec'], 7: ['i', 'is_owner'], 8: ['i', 'status'] },
    RanchFacility: { 1: ['i', 'id'], 7: ['i', 'level'], 8: ['i', 'facility_id'], 21: ['m:RanchFeedMachine', 'feed_machine'] },
    RanchFacilityReply: { 1: ['m:RanchFacility', 'info'] },
    RanchAddFeedReq: { 1: ['i', 'id'], 2: ['i', 'count'], 3: ['i', 'use_gold'], 4: ['i', 'host_gid'] },
    RanchBagTabReq: { 1: ['i', 'scene_id'] },
    RanchCubData: { 1: ['i', 'cub_id'], 2: ['i', 'animal_id'] },
    RanchItemExtra: { 2: ['m:RanchCubData', 'cub'] },
    RanchSaleMetadata: { 4: ['m:Item', 'value'] },
    RanchInventoryItem: {
        1: ['i', 'id'], 2: ['i', 'count'], 6: ['i', 'uid'],
        11: ['m:RanchItemExtra', 'extra'], 12: ['i', 'tab'],
        100: ['m:RanchSaleMetadata', 'sale'],
    },
    RanchInventoryReply: { 1: ['rm:RanchInventoryItem', 'items'], 2: ['rm:RanchInventoryItem', 'currencies'] },
    RanchShopProfile: { 1: ['i', 'id'], 2: ['s', 'name'], 3: ['i', 'type'] },
    RanchShopProfilesReply: { 1: ['rm:RanchShopProfile', 'profiles'] },
    RanchTaskReq: { 1: ['i', 'scene_id'] },
    RanchSceneReq: { 1: ['i', 'scene_id'] },
    RanchTaskReply: { 1: ['m:TaskInfo', 'task_info'] },
    RanchShopCondition: { 1: ['i', 'type'], 2: ['i', 'value'] },
    RanchShopGood: {
        1: ['i', 'id'], 2: ['i', 'bought'], 3: ['i', 'price'], 4: ['i', 'limit'],
        5: ['i', 'unlocked'], 6: ['i', 'animal_id'], 7: ['i', 'count'], 8: ['rm:RanchShopCondition', 'conditions'],
    },
    RanchShopReply: { 1: ['rm:RanchShopGood', 'goods'] },
};

const services = {
    animal: 'gamepb.animalpb.AnimalService', ranch: 'gamepb.animalpb.RanchService',
    homestead: 'gamepb.homesteadpb.HomesteadService', feed: 'gamepb.homesteadpb.FeedMachineService',
};

function cubLevel(good) {
    return Math.max(0, ...(good.conditions || []).filter(condition => condition.type === 3).map(condition => condition.value || 0));
}

function matchesRanchType(ranch, animalId) {
    // The verified shop's 600xx series belongs to type 1, and 700xx to type 2.
    const family = { 1: 6, 2: 7 }[ranch.type];
    return family !== undefined && Number.isSafeInteger(animalId) &&
        Math.floor(animalId / 10000) === family && animalId % 10000 > 0 && animalId % 10000 < 1000;
}

function selectHighestCub(ranch, goods) {
    return goods.filter(good => matchesRanchType(ranch, good.animal_id) && good.unlocked &&
        good.price > 0 && cubLevel(good) > 0 && (!good.limit || (good.bought || 0) < good.limit))
        .sort((a, b) => cubLevel(b) - cubLevel(a) || b.price - a.price || a.id - b.id)[0];
}

function selectRanchSaleItems(items) {
    const seen = new Set();
    return items.filter(item => {
        const price = item.sale?.value;
        if (item.tab !== 5 || !Number.isSafeInteger(item.uid) || item.uid <= 0 ||
            !Number.isSafeInteger(item.count) || item.count <= 0 || !Number.isSafeInteger(item.id) || item.id <= 0 ||
            ![1001, 1007].includes(price?.id) || !(price.count > 0) || seen.has(item.uid)) return false;
        seen.add(item.uid);
        return true;
    }).map(({ id, count, uid }) => ({ id, count, uid }));
}

function createRanch(codec) {
    const log = (client, text) => codec.log ? codec.log(text, client.tag()) : console.log(`[牧场] ${text}`);
    const pause = async () => { if (codec.gap) await codec.gap(0.7); };
    const call = async (client, service, method, request, value, response) => {
        if (client.closedByUser || !client.loggedIn) throw new Error('游戏连接未就绪');
        const reply = await client.call(service, method, codec.pbEncode(request, value), 12000);
        await pause();
        return codec.pbDecode(response, reply.body || Buffer.alloc(0));
    };
    async function read(client) {
        const detail = await call(client, services.animal, 'GetRanchDetail', 'RanchDetailReq', {}, 'RanchDetailReply');
        const buildings = await call(client, services.homestead, 'GetBuildingList', 'Empty', {}, 'RanchBuildingsReply');
        const bag = await call(client, 'gamepb.itempb.ItemService', 'GetBag', 'RanchBagTabReq', { scene_id: 2 }, 'RanchInventoryReply');
        const facility = await call(client, services.homestead, 'GetFacilityDetail', 'RanchFacilityReq', { id: 10002 }, 'RanchFacilityReply');
        const catalog = await client.call('gamepb.shoppb.ShopService', 'ShopInfo', codec.pbEncode('ShopInfoReq', {shop_id: 5}), 12000);
        return { detail, buildings, bag, facility, cubShopHex: catalog.body.toString('hex') };
    }

    const detail = client => call(client, services.animal, 'GetRanchDetail', 'RanchDetailReq', {}, 'RanchDetailReply');
    const refs = ranch => (ranch.animals || []).map(animal => ({ ranch_id: ranch.id, animal_id: animal.instance_id }));
    function stateFile(client) {
        return path.join(codec.stateDir(), `ranch-${client.user.gid}.json`);
    }
    function load(client) {
        if (client.ranchState) return client.ranchState;
        let saved = {};
        try { saved = JSON.parse(fs.readFileSync(stateFile(client), 'utf8')); } catch (_) { /* first run */ }
        client.ranchState = { profiles: saved.profiles || {}, failures: 0, cooldownUntil: 0, stats: {}, ...saved };
        return client.ranchState;
    }
    function save(client, state) {
        const file = stateFile(client), temp = file + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(temp, file);
    }
    function remember(state, ranches) {
        for (const ranch of ranches) {
            if (!(ranch.id > 0) || !(ranch.capacity > 0)) throw new Error('牧场数据缺少有效棚舍编号或容量');
            const ids = [...new Set((ranch.animals || []).map(animal => animal.animal_id).filter(id => id > 0))];
            if (ids.length) state.profiles[ranch.id] = { type: ranch.type, animalIds: ids };
        }
    }
    const increase = (state, key, amount) => { state.stats[key] = (state.stats[key] || 0) + amount; };
    async function attempt(client, label, action) {
        try { return await action(); }
        catch (error) { log(client, `牧场 ${label}失败：${error.message}`); return null; }
    }

    async function replenish(client, ranches, state) {
        const empty = ranches.filter(ranch => ranch.capacity > (ranch.animals || []).length);
        if (!empty.length || process.env.QQFARM_RANCH_PLACE === '0') return;
        const bag = await call(client, 'gamepb.itempb.ItemService', 'GetBag', 'RanchBagTabReq', { scene_id: 2 }, 'RanchInventoryReply');
        const stock = new Map();
        // Only cub-tab items may be consumed. Adult animals and produce use a different tab.
        for (const item of bag.items || []) if (item.tab === 6 && item.count > 0) stock.set(item.id, (stock.get(item.id) || 0) + item.count);
        const catalog = await call(client, 'gamepb.shoppb.ShopService', 'ShopInfo', 'ShopInfoReq', { shop_id: 5 }, 'RanchShopReply');
        let gold = (bag.currencies || []).find(item => item.id === 1001)?.count || 0;
        let budget = 100000;
        for (const ranch of empty) {
            const free = ranch.capacity - (ranch.animals || []).length;
            let animalId, count = 0;
            if (process.env.QQFARM_RANCH_BUY !== '0') {
                const good = selectHighestCub(ranch, catalog.goods || []);
                if (good) {
                    const quantity = Math.min(free, Math.floor(Math.min(gold, budget) / good.price), good.limit ? good.limit - (good.bought || 0) : free);
                    if (quantity > 0) {
                        const bought = await call(client, 'gamepb.shoppb.ShopService', 'BuyGoods', 'BuyGoodsReq',
                            { goods_id: good.id, num: quantity, price: good.price }, 'BuyGoodsReply');
                        const received = (bought.get_items || []).filter(item => item.id === good.animal_id).reduce((sum, item) => sum + (item.count || 0), 0);
                        if (received > 0) {
                            animalId = good.animal_id;
                            count = Math.min(free, received);
                            gold -= quantity * good.price;
                            budget -= quantity * good.price;
                            good.bought = (good.bought || 0) + quantity;
                            increase(state, 'cubPurchases', received);
                            log(client, `牧场 优先购买最高等级幼崽#${animalId}（解锁等级${cubLevel(good)}）x${received}（单价${good.price}）`);
                        } else { log(client, '牧场 购买回包未确认幼崽，跳过补养并重新查询'); break; }
                    } else log(client, `牧场 最高等级幼崽#${good.animal_id}超出余额或本轮预算，检查背包幼崽`);
                }
            }
            if (!count) {
                const levels = new Map((catalog.goods || []).map(good => [good.animal_id, cubLevel(good)]));
                animalId = [...stock.keys()].filter(id => matchesRanchType(ranch, id) && stock.get(id) > 0)
                    .sort((a, b) => (levels.get(b) || 0) - (levels.get(a) || 0) || a - b)[0];
                count = animalId ? Math.min(free, stock.get(animalId)) : 0;
            }
            if (!count) { log(client, `牧场 棚舍#${ranch.id}暂无可确认的幼崽，跳过补养`); continue; }
            const before = (ranch.animals || []).length;
            await call(client, services.animal, 'PlaceAnimal', 'RanchPlaceReq',
                { items: Array.from({ length: count }, () => ({ ranch_id: ranch.id, animal_id: animalId })) }, 'RanchDetailReply');
            const fresh = await detail(client);
            const current = (fresh.ranches || []).find(item => item.id === ranch.id);
            const placed = Math.max(0, Math.min(count, (current?.animals || []).length - before));
            stock.set(animalId, Math.max(0, (stock.get(animalId) || 0) - placed));
            increase(state, 'placed', placed);
            log(client, `牧场 棚舍#${ranch.id}补养 ${placed}/${count} 只`);
        }
    }

    async function feedMachine(client, state) {
        const buildings = await call(client, services.homestead, 'GetBuildingList', 'Empty', {}, 'RanchBuildingsReply');
        const ids = [...new Set([...(buildings.items || []).map(item => item.id), ...(state.feedMachineIds || [10002])])].slice(0, 12);
        for (const id of ids) {
            const result = await attempt(client, `读取设施#${id}`, () => call(client, services.homestead, 'GetFacilityDetail', 'RanchFacilityReq', { id }, 'RanchFacilityReply'));
            const machine = result?.info?.feed_machine;
            if (!machine || machine.is_owner !== 1) continue;
            state.feedMachineIds = [...new Set([...(state.feedMachineIds || []), id])];
            if (machine.count > 0 && machine.status !== 1 && machine.status !== 2) continue;
            await call(client, services.feed, 'AddFeed', 'RanchAddFeedReq', { id, count: 10, use_gold: 0 }, 'Empty');
            const checked = await call(client, services.homestead, 'GetFacilityDetail', 'RanchFacilityReq', { id }, 'RanchFacilityReply');
            const count = checked.info?.feed_machine?.count || 0;
            if (count > (machine.count || 0)) {
                increase(state, 'grassAdded', count - (machine.count || 0));
                log(client, `牧场 草料机#${id}添草成功，余量${count}`);
            } else log(client, `牧场 草料机#${id}添草未确认，下轮重新查询`);
        }
    }

    async function tasks(client, state) {
        const result = await call(client, 'gamepb.taskpb.TaskService', 'TaskInfo', 'RanchTaskReq', { scene_id: 2 }, 'RanchTaskReply');
        const info = result.task_info || {};
        const all = [...(info.growth_tasks || []), ...(info.daily_tasks || []), ...(info.tasks || [])];
        const ids = [...new Set(all.filter(task => task.task_type === 5 && !task.is_claimed && task.is_unlocked &&
            task.total_progress > 0 && task.progress >= task.total_progress).map(task => task.id))];
        for (const id of ids) {
            await call(client, 'gamepb.taskpb.TaskService', 'ClaimTaskReward', 'ClaimTaskReq', { id }, 'ClaimTaskReply');
            increase(state, 'tasks', 1);
            log(client, `牧场 领取每日任务#${id}`);
        }
    }

    async function sellProducts(client, state) {
        if (process.env.QQFARM_RANCH_SELL === '0') return;
        const bag = await call(client, 'gamepb.itempb.ItemService', 'GetBag', 'RanchBagTabReq', { scene_id: 2 }, 'RanchInventoryReply');
        const candidates = selectRanchSaleItems(bag.items || []);
        let sold = 0;
        const earned = {};
        for (let offset = 0; offset < candidates.length; offset += 15) {
            const batch = candidates.slice(offset, offset + 15);
            const reply = await call(client, 'gamepb.itempb.ItemService', 'Sell', 'SellReq', { items: batch }, 'SellReply');
            const requested = new Map(batch.map(item => [item.uid, item]));
            const confirmed = new Map();
            for (const item of reply.sell_items || []) {
                const request = requested.get(item.uid);
                if (request && item.id === request.id && item.count > 0 && item.count <= request.count) confirmed.set(item.uid, item);
            }
            const total = [...confirmed.values()].reduce((sum, item) => sum + item.count, 0);
            sold += total;
            increase(state, 'soldStacks', confirmed.size);
            increase(state, 'soldItems', total);
            for (const item of reply.get_items || []) {
                if (![1001, 1007].includes(item.id) || !(item.count > 0)) continue;
                earned[item.id] = (earned[item.id] || 0) + item.count;
                increase(state, item.id === 1001 ? 'saleGold' : 'saleRanchCoins', item.count);
            }
            if (confirmed.size !== batch.length) log(client, `牧场 出售仅确认 ${confirmed.size}/${batch.length} 堆，下轮重新查询`);
        }
        if (candidates.length) {
            const rewards = Object.entries(earned).map(([id, value]) => `${id === '1001' ? '金币' : '牧场币'}+${value}`).join('、');
            log(client, `牧场 出售产物及已收获动物 ${sold} 件${rewards ? '，' + rewards : ''}`);
            state.lastSaleAt = Date.now();
        }
        return { sold, earned };
    }

    async function cycle(client) {
        const state = load(client);
        if (state.cooldownUntil > Date.now()) return;
        state.stats = state.stats || {};
        let sceneChanged = false;
        try {
            await call(client, 'gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', 'RanchSceneReq', { scene_id: 2 }, 'Empty');
            sceneChanged = true;
            let result = await detail(client);
            let ranches = result.ranches || [];
            if (!ranches.length) throw new Error('未获得棚舍数据');
            remember(state, ranches);
            log(client, `牧场巡查：${ranches.length} 个棚舍 | 动物 ${ranches.reduce((sum, r) => sum + (r.animals || []).length, 0)} 只 | 可收货架 ${ranches.reduce((sum, r) => sum + (r.shelves || []).filter(s => s.can_collect).length, 0)} 个`);
            if (ranches.some(r => (r.animals || []).some(a => a.can_deliver))) {
                const triggered = await attempt(client, '启动产出交付', () => call(client, services.animal, 'TriggerProduce', 'RanchDetailReq', {}, 'RanchDetailReply'));
                if (triggered) {
                    increase(state, 'productions', 1);
                    ranches = (await detail(client)).ranches || [];
                    log(client, '牧场 已启动可交付动物的产出流程');
                }
            }
            for (const [operation, label, key] of [[3, '动物', 'animalsHarvested'], [2, '货架产物', 'shelvesHarvested']]) {
                const targets = ranches.flatMap(ranch => (operation === 3 ? (ranch.animals || []).filter(a => a.can_harvest).map(a => ({ ranch_id: ranch.id, animal_id: a.instance_id }))
                    : (ranch.shelves || []).filter(s => s.can_collect).map(s => ({ ranch_id: ranch.id, animal_id: s.slot }))));
                if (!targets.length) continue;
                const done = await attempt(client, `收获${label}`, async () => {
                    await call(client, services.animal, 'HarvestRanch', 'RanchHarvestReq', {
                        ranch_ids: [...new Set(targets.map(t => t.ranch_id))], operation,
                    }, 'RanchDetailReply');
                    const fresh = await detail(client);
                    if (!(fresh.ranches || []).length) throw new Error('收获后无牧场详情，无法确认');
                    let confirmed = 0;
                    for (const target of targets) {
                        const ranch = fresh.ranches.find(r => r.id === target.ranch_id);
                        if (!ranch) continue;
                        if (operation === 3) {
                            const animal = (ranch.animals || []).find(a => a.instance_id === target.animal_id);
                            if (!animal || !animal.can_harvest) confirmed++;
                        } else {
                            const shelf = (ranch.shelves || []).find(s => s.slot === target.animal_id);
                            if (!shelf || !shelf.can_collect) confirmed++;
                        }
                    }
                    increase(state, key, confirmed);
                    log(client, `牧场 收获${label} ${confirmed}/${targets.length} 个（已复查）`);
                    ranches = fresh.ranches;
                    return true;
                });
                if (!done) break;
            }
            await attempt(client, '出售产物', () => sellProducts(client, state));
            await attempt(client, '补养', () => replenish(client, ranches, state));
            // Re-read after harvesting/placement so no stale animal references are used.
            result = await detail(client);
            ranches = result.ranches || [];
            for (const ranch of ranches) {
                if ((ranch.hazards || []).length) await attempt(client, '清扫', async () => {
                    await call(client, services.ranch, 'CleanAllRanch', 'RanchDetailReq', { ranch_ids: [ranch.id] }, 'Empty');
                    increase(state, 'cleaned', 1);
                    log(client, `牧场 清扫棚舍#${ranch.id}`);
                });
                const hungry = (ranch.animals || []).filter(a => a.can_feed && a.grass_blocked);
                if (hungry.length) await attempt(client, '喂食', async () => {
                    await call(client, services.animal, 'FeedAnimal', 'RanchFeedReq', {
                        animals: refs({ ...ranch, animals: hungry }), bucket_type: 2,
                    }, 'RanchDetailReply');
                    increase(state, 'fed', hungry.length);
                    log(client, `牧场 普通饲料喂食 ${hungry.length} 只`);
                });
            }
            let stroked = 0;
            for (const ranch of ranches) for (const animal of ranch.animals || []) {
                if (process.env.QQFARM_RANCH_STROKE !== '1' || stroked >= 8 || !animal.mutation?.strokable || (animal.mutation.stroked_gids || []).includes(client.user.gid)) continue;
                const reply = await attempt(client, '抚摸', () => call(client, services.ranch, 'StrokeAnimal', 'RanchStrokeReq', {
                    host_gid: client.user.gid, animal: { ranch_id: ranch.id, animal_id: animal.instance_id },
                }, 'RanchStrokeReply'));
                stroked++;
                if (reply) {
                    if (reply.triggered) increase(state, 'stroked', 1);
                    if (!reply.remaining) stroked = 8;
                } else stroked = 8;
            }
            await attempt(client, '添草', () => feedMachine(client, state));
            const now = Date.now();
            if (!state.tasksAt || now - state.tasksAt >= 600000) {
                state.tasksAt = now;
                await attempt(client, '任务', () => tasks(client, state));
            }
            state.latest = (await detail(client)).ranches || [];
            state.lastSuccessAt = Date.now();
            state.failures = 0;
            state.lastError = '';
        } catch (error) {
            state.failures = (state.failures || 0) + 1;
            state.lastError = error.message;
            if (state.failures >= 3) state.cooldownUntil = Date.now() + 600000;
            log(client, `牧场巡查失败：${error.message}${state.cooldownUntil > Date.now() ? '，暂停10分钟后重试' : ''}`);
        } finally {
            if (sceneChanged) {
                try { await call(client, 'gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', 'RanchSceneReq', { scene_id: 1 }, 'Empty'); }
                catch (error) {
                    state.lastError = '恢复农场场景失败: ' + error.message;
                    log(client, state.lastError);
                    if (client.ws?.terminate) client.ws.terminate();
                    else if (client.ws?.socket?.destroy) client.ws.socket.destroy();
                }
            }
            state.lastCheckAt = Date.now();
            try { save(client, state); } catch (error) { log(client, `牧场状态保存失败：${error.message}`); }
        }
        return state;
    }
    function installOnFarmCalls(client) {
        if (client.ranchPatrolVersion === 'sale-20261203') return false;
        const originalCall = client.call;
        client.call = async function(service, method, body, timeout) {
            if (service === 'gamepb.plantpb.PlantService' && method === 'AllLands' &&
                !codec.pbDecode('AllLandsReq', body).host_gid && !client.ranchBusy &&
                process.env.QQFARM_RANCH !== '0' && Date.now() - (client.lastRanchAt || 0) >= 90000) {
                client.ranchBusy = true;
                client.lastRanchAt = Date.now();
                try { await cycle(client); }
                finally { client.ranchBusy = false; }
            }
            return originalCall.call(this, service, method, body, timeout);
        };
        client.ranchPatrolHook = true;
        client.ranchPatrolVersion = 'sale-20261203';
        return true;
    }
    return { read, call, cycle, sellProducts, installOnFarmCalls };
}

module.exports = { schemas, services, createRanch, selectHighestCub, matchesRanchType, cubLevel, selectRanchSaleItems };
