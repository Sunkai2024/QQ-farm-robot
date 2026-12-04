/**
 * QQ farm and ranch worker for Node.js.
 * Farm foundation: Xx1aoy1/qq-farm, src/qqfarm.js.
 * https://github.com/Xx1aoy1/qq-farm
 * Reference commit: b131b399052ba012b50956e23bb870bb1161dfc9.
 * Modified with friend patrol, seed/sale handling, recovery and ranch integration.
 * Configuration: .env.example and README.md.
 * Provenance and redistribution status: LICENSE and THIRD_PARTY_NOTICES.md.
 * The proprietary runtime WASM is deliberately excluded from this source tree.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const https = require('https');
const EventEmitter = require('events');

// ============================================================================
// 〇、env 文件加载（青龙面板里不方便加环境变量时，用一个文件就行）
//    查找顺序：$QQFARM_ENV_FILE → /ql/data/qqfarm/env → 脚本同目录 .env
//    文件格式：KEY=VALUE，一行一个，# 开头为注释；已存在的环境变量优先
// ============================================================================
(function loadEnvFile() {
    if (process.env.QQFARM_NO_ENV_FILE === '1') return;
    const paths = [];
    if (process.env.QQFARM_ENV_FILE) paths.push(process.env.QQFARM_ENV_FILE);
    paths.push('/ql/data/qqfarm/env');
    paths.push(path.join(__dirname, '.env'));
    for (const p of paths) {
        try {
            if (!fs.existsSync(p)) continue;
            const txt = fs.readFileSync(p, 'utf8');
            let loaded = 0;
            for (const raw of txt.split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith('#')) continue;
                const i = line.indexOf('=');
                if (i <= 0) continue;
                const k = line.slice(0, i).trim();
                let v = line.slice(i + 1).trim();
                if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
                // Explicit process environment takes precedence over file configuration.
                if (process.env[k] === undefined) {
                    process.env[k] = v;
                    loaded += 1;
                }
            }
            if (loaded) console.log(`[env] 已从 ${p} 载入 ${loaded} 项配置`);
            break;
        } catch (_) { /* ignore */ }
    }
})();

// ============================================================================
// 一、配置（全部可用环境变量覆盖）
// ============================================================================
function envStr(names, def) {
    for (const n of names) {
        const v = process.env[n];
        if (v !== undefined && String(v).trim() !== '') return String(v).trim();
    }
    return def;
}
function envInt(names, def) {
    const v = envStr(names, '');
    if (v === '') return def;
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : def;
}
function envBool(names, def) {
    const v = envStr(names, '');
    if (v === '') return def;
    if (/^(1|true|yes|on|y)$/i.test(v)) return true;
    if (/^(0|false|no|off|n)$/i.test(v)) return false;
    return def;
}

const CFG = {
    // ---- 登录 ----
    urls: envStr(['QQFARM_URL', 'qqfarm_url'], ''),                 // 直接粘抓包得到的整条 wss URL（最稳）
    codes: envStr(['QQFARM_CODE', 'qqfarm_code', 'FARM_CODE', 'QQ_FARM_CODE'], ''),
    codeFile: envStr(['QQFARM_CODE_FILE', 'qqfarm_code_file'], ''),   // 从抓包器写出的 code 文件里取最新 code
    openid: envStr(['QQFARM_OPENID', 'qqfarm_openid'], ''),         // 抓包 URL 里的 openid，可长期复用
    platform: envStr(['QQFARM_PLATFORM', 'qqfarm_platform'], 'qq'), // qq | wx
    osType: envStr(['QQFARM_OS', 'qqfarm_os'], 'Windows'),          // Windows | iOS | Android
    version: envStr(['QQFARM_VERSION', 'qqfarm_version'], '1.17.1.14_20261117'),
    sceneId: envStr(['QQFARM_SCENE', 'qqfarm_scene'], '1256'),
    serverUrl: envStr(['QQFARM_SERVER', 'qqfarm_server'], 'wss://gate-obt.nqf.qq.com/prod/ws'),

    // ---- 运行模式 ----
    mode: (envStr(['QQFARM_MODE', 'qqfarm_mode'], 'once').toLowerCase() === 'loop') ? 'loop' : 'once',
    runMinutes: envInt(['QQFARM_RUN_MINUTES', 'qqfarm_run_minutes'], 0),  // loop 模式总时长；0/负数 = 不限（长期挂机）
    loginRetry: envInt(['QQFARM_LOGIN_RETRY', 'qqfarm_login_retry'], 3),  // 登录被拒(400)重试次数，0/1=不重试
    deadTtl: envInt(['QQFARM_DEAD_TTL', 'qqfarm_dead_ttl'], 20),         // 失效 code 冷却分钟，到期自动解禁；0=永久拉黑
    deadNotifyMin: envInt(['QQFARM_DEAD_NOTIFY', 'qqfarm_dead_notify'], 360), // 「该换 code 了」提醒的最小间隔(分钟)
    farmTick: envInt(['QQFARM_FARM_TICK', 'qqfarm_farm_tick'], 90),        // loop 内自家农场巡查(秒)
    friendTick: envInt(['QQFARM_FRIEND_TICK', 'qqfarm_friend_tick'], 600), // loop 内好友巡查(秒)
    ranch: envBool(['QQFARM_RANCH'], true),
    ranchTick: envInt(['QQFARM_RANCH_TICK'], 90),
    timeout: envInt(['QQFARM_TIMEOUT', 'qqfarm_timeout'], 15000),
    delay: envInt(['QQFARM_DELAY', 'qqfarm_delay'], 350),                  // 操作间隔基数(ms)
    debug: envBool(['QQFARM_DEBUG', 'qqfarm_debug'], false),
    force: envBool(['QQFARM_FORCE', 'qqfarm_force'], false),   // 忽略「code 已失效」记录，强制再试一次

    // ---- 种植 ----
    strategy: envStr(['QQFARM_STRATEGY', 'qqfarm_strategy'], 'bag').toLowerCase(), // bag | level | exp | preferred
    preferredSeed: envInt(['QQFARM_SEED', 'qqfarm_seed'], 0),
    autoBuySeed: envBool(['QQFARM_SEED_BUY', 'qqfarm_seed_buy'], true),   // 背包无种子时去种子商店买
    shopSeedId: envInt(['QQFARM_SEED_SHOP', 'qqfarm_seed_shop'], 2),      // 2=种子商店

    // ---- 施肥 ----
    fertilizer: envStr(['QQFARM_FERTILIZER', 'qqfarm_fertilizer'], 'normal').toLowerCase(), // none|normal|organic|both
    fertLimit: envInt(['QQFARM_FERT_LIMIT', 'qqfarm_fert_limit'], 24),   // 单次运行普通化肥上限
    organicLimit: envInt(['QQFARM_ORGANIC_LIMIT', 'qqfarm_organic_limit'], 20), // 单次运行有机肥上限

    // ---- 其它自动化 ----
    autoSell: envBool(['QQFARM_SELL', 'qqfarm_sell'], true),
    autoFriend: envBool(['QQFARM_FRIEND', 'qqfarm_friend'], true),
    friendMax: envInt(['QQFARM_FRIEND_MAX', 'qqfarm_friend_max'], 30),
    friendBad: envBool(['QQFARM_FRIEND_BAD', 'qqfarm_friend_bad'], false), // 给好友放虫/放草
    autoTask: envBool(['QQFARM_TASK', 'qqfarm_task'], true),
    autoEmail: envBool(['QQFARM_EMAIL', 'qqfarm_email'], true),
    autoShare: envBool(['QQFARM_SHARE', 'qqfarm_share'], true),
    autoVip: envBool(['QQFARM_VIP', 'qqfarm_vip'], true),
    autoMonthCard: envBool(['QQFARM_MONTHCARD', 'qqfarm_monthcard'], true),
    autoRedPacket: envBool(['QQFARM_REDPACKET', 'qqfarm_redpacket'], true),
    autoGift: envBool(['QQFARM_GIFT', 'qqfarm_gift'], true),           // 商城免费礼包
    autoIllustrated: envBool(['QQFARM_ILLUSTRATED', 'qqfarm_illustrated'], true),
    acceptFriendReq: envBool(['QQFARM_ACCEPT', 'qqfarm_accept'], false),

    // ---- 通知 ----
    notify: envBool(['QQFARM_NOTIFY', 'qqfarm_notify'], true),
    webhook: envStr(['QQFARM_WEBHOOK', 'qqfarm_webhook'], ''),
    pushplus: envStr(['QQFARM_PUSHPLUS', 'qqfarm_pushplus'], ''),
    bark: envStr(['QQFARM_BARK', 'BARK_URL', 'qqfarm_bark'], ''),   // Bark：填 key 或完整 https://api.day.app/xxx
    barkGroup: envStr(['QQFARM_BARK_GROUP', 'qqfarm_bark_group'], 'QQ农场'),
    stateDir: envStr(['QQFARM_STATE_DIR', 'qqfarm_state_dir'], ''),
};

const UA_MINI = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI ' +
    'MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)';

const FERT_NORMAL = 1011;
const FERT_ORGANIC = 1012;

// 生长阶段
const PHASE = { SEED: 1, GERM: 2, SMALL: 3, LARGE: 4, BLOOM: 5, MATURE: 6, DEAD: 7 };
const PHASE_CN = { 1: '种子', 2: '发芽', 3: '小叶', 4: '大叶', 5: '开花', 6: '成熟', 7: '枯死' };

// ============================================================================
// 二、日志 & 小工具
// ============================================================================
const C = {
    r: '\x1b[31m', g: '\x1b[32m', y: '\x1b[33m', b: '\x1b[36m', m: '\x1b[35m', d: '\x1b[90m', x: '\x1b[0m',
};
const LOG_LINES = [];
function nowStr(d) {
    const p = n => String(n).padStart(2, '0');
    const t = d || new Date();
    return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}
function redactSensitive(value) {
    let text = String(value);
    const secrets = [CFG.codes, CFG.openid, CFG.webhook, CFG.pushplus, CFG.bark];
    for (const raw of String(CFG.urls || '').split(/[\r\n|]+/)) {
        try {
            const url = new URL(raw);
            secrets.push(raw);
            for (const [key, val] of url.searchParams) {
                if (/code|openid|open_id|token|ticket|uin|auth|sign|key|session/i.test(key)) secrets.push(val);
            }
        } catch (_) { /* no configured URL */ }
    }
    for (const secret of secrets.filter(s => s && s.length >= 6).sort((a, b) => b.length - a.length)) {
        text = text.split(secret).join('[REDACTED]');
    }
    return text
        .replace(/([?&](?:code|openid|open_id|token|ticket|uin|auth|sign|key|session_id)=)[^&\s'"<>]+/gi, '$1[REDACTED]')
        .replace(/((?:["']?(?:access_token|session_token|token|ticket|openid|open_id|authorization|cookie)["']?)\s*[:=]\s*)[^,}\s]+/gi, '$1[REDACTED]')
        .replace(/\b[a-f0-9]{32,}\b/gi, '[REDACTED]');
}
function log(msg, tag = '') {
    const line = redactSensitive(`[${nowStr()}]${tag ? '[' + tag + ']' : ''} ${msg}`);
    console.log(line);
    LOG_LINES.push(line);
    if (LOG_LINES.length > 600) LOG_LINES.shift();
}
function logOk(msg, tag = '') { log(`${C.g}${msg}${C.x}`, tag); }
function logWarn(msg, tag = '') { log(`${C.y}${msg}${C.x}`, tag); }
function logErr(msg, tag = '') { log(`${C.r}${msg}${C.x}`, tag); }
function logDbg(msg, tag = '') { if (CFG.debug) log(`${C.d}${msg}${C.x}`, tag ? tag + ':DBG' : 'DBG'); }

const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms | 0)));
// 带随机抖动的操作间隔，避免机械心跳被风控
async function gap(mul = 1) {
    const base = CFG.delay * mul;
    await sleep(base * (0.6 + Math.random() * 0.8));
}
function n(v) { const x = Number(v); return Number.isFinite(x) ? x : 0; }
function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}
function short(seedName, max = 8) {
    const s = String(seedName || '');
    return s.length > max ? s.slice(0, max) : s;
}

// ============================================================================
// 三、轻量 protobuf（schema 驱动，编解码自动跳过未知字段）
//    类型记号： i=int64/varint  s=string  b=bytes  f=float  m:Msg=子消息
//              加前缀 r 表示 repeated（ri 为 packed varint，rm:Msg 为重复消息）
//              map:X 表示 map<int64,X>
// ============================================================================
const S = {
    // ---- 网关层 ----
    Gate: { 1: ['m:Meta', 'meta'], 2: ['b', 'body'] },
    Meta: {
        1: ['s', 'service_name'], 2: ['s', 'method_name'], 3: ['i', 'message_type'],
        4: ['i', 'client_seq'], 5: ['i', 'server_seq'], 6: ['i', 'error_code'], 7: ['s', 'error_message'],
    },
    Event: { 1: ['s', 'message_type'], 2: ['b', 'body'] },
    Kickout: { 1: ['i', 'reason'], 2: ['s', 'reason_message'] },
    Empty: {},

    // ---- 用户 ----
    DeviceInfo: {
        1: ['s', 'client_version'], 2: ['s', 'sys_software'], 5: ['s', 'network'],
        10: ['i', 'memory'], 13: ['s', 'device_id'],
    },
    ReportData: {
        5: ['s', 'minigame_channel'], 6: ['i', 'minigame_platid'],
    },
    // 2026-11 新版登录取自真实抓包（gamepb.userpb.UserService/PlayerLogin）
    //  f1 = 会话随机数  f2 = openid  f3 = 设备信息  f4 = 103  f5 = "1007"
    //  f6 = 上报(渠道 other-qq)  f7 = 客户端指纹串
    LoginReq: {
        1: ['i', 'session_id'], 2: ['s', 'open_id'], 3: ['m:DeviceInfo', 'device_info'],
        4: ['i', 'telecom_oper'], 5: ['s', 'screen'], 6: ['m:ReportData', 'report_data'],
        7: ['s', 'sign'],
    },
    Basic: {
        1: ['i', 'gid'], 2: ['s', 'name'], 3: ['i', 'level'], 4: ['i', 'exp'],
        5: ['i', 'gold'], 6: ['s', 'open_id'], 13: ['i', 'authorized_status'],
    },
    LoginReply: { 1: ['m:Basic', 'basic'], 3: ['i', 'time_now_millis'], 4: ['i', 'is_first_login'] },
    HeartbeatReq: { 1: ['i', 'gid'], 2: ['s', 'client_version'] },
    HeartbeatReply: { 1: ['i', 'server_time'] },

    // ---- 农场 ----
    MutantInfo: { 1: ['i', 'mutant_time'], 2: ['i', 'mutant_config_id'], 3: ['i', 'weather_id'] },
    PlantPhaseInfo: {
        1: ['i', 'phase'], 2: ['i', 'begin_time'], 3: ['i', 'phase_id'],
        6: ['i', 'dry_time'], 7: ['i', 'weeds_time'], 8: ['i', 'insect_time'],
        9: ['map:i', 'ferts_used'], 10: ['rm:MutantInfo', 'mutants'],
    },
    PlantInfo: {
        1: ['i', 'id'], 2: ['s', 'name'], 4: ['rm:PlantPhaseInfo', 'phases'], 5: ['i', 'season'],
        6: ['i', 'dry_num'], 9: ['i', 'stole_num'], 10: ['i', 'fruit_id'], 11: ['i', 'fruit_num'],
        12: ['ri', 'weed_owners'], 13: ['ri', 'insect_owners'], 14: ['ri', 'stealers'],
        15: ['i', 'grow_sec'], 16: ['i', 'stealable'], 17: ['i', 'left_inorc_fert_times'],
        18: ['i', 'left_fruit_num'], 20: ['ri', 'mutant_config_ids'],
    },
    LandBuff: { 1: ['i', 'plant_yield_bonus'], 2: ['i', 'planting_time_reduction'], 3: ['i', 'plant_exp_bonus'] },
    Cond: { 1: ['i', 'need_level'], 2: ['i', 'need_gold'] },
    LandInfo: {
        1: ['i', 'id'], 2: ['i', 'unlocked'], 3: ['i', 'level'], 4: ['i', 'max_level'],
        5: ['i', 'could_unlock'], 6: ['i', 'could_upgrade'],
        7: ['m:Cond', 'unlock_condition'], 8: ['m:Cond', 'upgrade_condition'],
        9: ['m:LandBuff', 'buff'], 10: ['m:PlantInfo', 'plant'], 11: ['i', 'is_shared'],
        12: ['i', 'can_share'], 13: ['i', 'master_land_id'], 14: ['ri', 'slave_land_ids'],
        15: ['i', 'land_size'], 16: ['i', 'lands_level'],
    },
    OperationLimit: {
        1: ['i', 'id'], 2: ['i', 'day_times'], 3: ['i', 'day_times_lt'],
        4: ['i', 'day_share_id'], 5: ['i', 'day_exp_times'], 6: ['i', 'day_ex_times_lt'],
    },
    LandsReply: {
        1: ['rm:LandInfo', 'lands'], 2: ['rm:OperationLimit', 'operation_limits'],
    },
    LandReply: { 1: ['rm:LandInfo', 'land'], 2: ['rm:OperationLimit', 'operation_limits'] },
    AllLandsReq: { 1: ['i', 'host_gid'] },
    HarvestReq: { 1: ['ri', 'land_ids'], 2: ['i', 'host_gid'], 3: ['i', 'is_all'] },
    LandIdsReq: { 1: ['ri', 'land_ids'], 2: ['i', 'host_gid'] },
    // 注意：放虫/放草请求的字段顺序与其它土地操作相反（host_gid=1, land_ids=2）
    PutBadReq: { 1: ['i', 'host_gid'], 2: ['ri', 'land_ids'] },
    PlantItem: { 1: ['i', 'seed_id'], 2: ['ri', 'land_ids'], 3: ['i', 'auto_slave'] },
    PlantReq: { 2: ['rm:PlantItem', 'items'] },
    FertilizeReq: { 1: ['ri', 'land_ids'], 2: ['i', 'fertilizer_id'] },
    FertilizeReply: { 1: ['rm:LandInfo', 'land'], 2: ['rm:OperationLimit', 'operation_limits'], 3: ['i', 'fertilizer'] },
    RemovePlantReq: { 1: ['ri', 'land_ids'] },
    CheckCanOperateReq: { 1: ['i', 'host_gid'], 2: ['i', 'operation_id'] },
    CheckCanOperateReply: { 1: ['i', 'can_operate'], 2: ['i', 'can_steal_num'] },
    LandsNotify: { 1: ['rm:LandInfo', 'lands'], 2: ['i', 'host_gid'] },

    // ---- 背包 / 物品 ----
    Item: {
        1: ['i', 'id'], 2: ['i', 'count'], 3: ['i', 'expire_time'], 6: ['i', 'uid'],
        7: ['i', 'is_new'], 8: ['ri', 'mutant_types'],
    },
    ItemBag: { 1: ['rm:Item', 'items'] },
    BagReply: { 1: ['m:ItemBag', 'item_bag'] },
    SellReq: { 1: ['rm:Item', 'items'] },
    SellReply: { 1: ['rm:Item', 'sell_items'], 2: ['rm:Item', 'get_items'] },
    ItemChg: { 1: ['m:Item', 'item'], 2: ['i', 'delta'] },
    ItemNotify: { 1: ['rm:ItemChg', 'items'] },

    // ---- 任务 / 活跃 ----
    Task: {
        1: ['i', 'id'], 2: ['i', 'progress'], 3: ['i', 'is_claimed'], 4: ['i', 'is_unlocked'],
        5: ['rm:Item', 'rewards'], 6: ['i', 'total_progress'], 7: ['i', 'share_multiple'],
        9: ['s', 'desc'], 10: ['i', 'task_type'], 11: ['i', 'group'], 12: ['i', 'cond_type'],
    },
    ActiveReward: { 1: ['i', 'point_id'], 2: ['i', 'need_progress'], 3: ['i', 'status'], 4: ['rm:Item', 'rewards'] },
    Active: { 1: ['i', 'type'], 2: ['i', 'progress'], 3: ['rm:ActiveReward', 'rewards'] },
    TaskInfo: {
        1: ['rm:Task', 'growth_tasks'], 2: ['rm:Task', 'daily_tasks'],
        3: ['rm:Task', 'tasks'], 4: ['rm:Active', 'actives'],
    },
    TaskInfoReply: { 1: ['m:TaskInfo', 'task_info'] },
    ClaimTaskReq: { 1: ['i', 'id'], 2: ['i', 'do_shared'] },
    BatchClaimTaskReq: { 1: ['ri', 'ids'], 2: ['i', 'do_shared'] },
    ClaimTaskReply: {
        1: ['rm:Item', 'items'], 2: ['m:TaskInfo', 'task_info'], 3: ['rm:Item', 'compensated_items'],
    },
    ClaimDailyRewardReq: { 1: ['i', 'type'], 2: ['ri', 'point_ids'] },

    // ---- 邮箱 ----
    EmailItem: {
        1: ['s', 'id'], 2: ['i', 'mail_type'], 3: ['s', 'title'], 4: ['i', 'claimed'],
        5: ['i', 'has_reward'], 7: ['s', 'subtitle'],
    },
    EmailListReq: { 1: ['i', 'box_type'] },
    EmailListReply: { 1: ['rm:EmailItem', 'emails'] },
    ClaimEmailReq: { 1: ['i', 'box_type'], 2: ['s', 'email_id'] },
    ClaimEmailReply: { 1: ['rm:Item', 'items'] },

    // ---- 商店 / 商城 ----
    GoodsInfo: {
        1: ['i', 'id'], 2: ['i', 'bought_num'], 3: ['i', 'price'], 4: ['i', 'limit_count'],
        5: ['i', 'unlocked'], 6: ['i', 'item_id'], 7: ['i', 'item_count'], 8: ['rm:Cond', 'conds'],
    },
    ShopInfoReq: { 1: ['i', 'shop_id'] },
    ShopInfoReply: { 1: ['rm:GoodsInfo', 'goods_list'] },
    BuyGoodsReq: { 1: ['i', 'goods_id'], 2: ['i', 'num'], 3: ['i', 'price'] },
    BuyGoodsReply: { 1: ['m:GoodsInfo', 'goods'], 2: ['rm:Item', 'get_items'], 3: ['rm:Item', 'cost_items'] },
    MallListReq: { 1: ['i', 'slot_type'] },
    MallListReply: { 1: ['rb', 'goods_list'], 2: ['i', 'timestamp'] },
    MallGoods: {
        1: ['i', 'goods_id'], 2: ['s', 'name'], 3: ['i', 'type'], 4: ['b', 'item_ids'],
        5: ['b', 'price'], 6: ['i', 'is_free'], 7: ['b', 'limit'], 8: ['i', 'is_limited'],
        10: ['s', 'discount'],
    },
    PurchaseReq: { 1: ['i', 'goods_id'], 2: ['i', 'count'], 3: ['i', 'slot_type'] },
    PurchaseReply: { 1: ['i', 'goods_id'], 2: ['i', 'count'], 3: ['b', 'reward_info'], 5: ['b', 'result'] },
    MonthCardInfo: { 1: ['i', 'goods_id'], 2: ['m:Item', 'reward'], 3: ['i', 'can_claim'] },
    MonthCardListReply: { 1: ['rm:MonthCardInfo', 'infos'] },
    ClaimMonthCardReq: { 1: ['i', 'goods_id'] },
    ClaimMonthCardReply: { 1: ['rm:Item', 'items'] },

    // ---- 红包 / 会员 / 分享 / 图鉴 ----
    RedPacketInfo: { 1: ['i', 'id'], 3: ['i', 'can_claim'] },
    RedPacketStatusReply: { 1: ['rm:RedPacketInfo', 'infos'] },
    ClaimRedPacketReq: { 1: ['i', 'id'] },
    ClaimRedPacketReply: { 1: ['i', 'status'], 2: ['m:Item', 'item'] },
    DailyGiftStatusReply: { 1: ['i', 'can_claim'], 2: ['i', 'has_gift'] },
    ClaimDailyGiftReply: { 1: ['rm:Item', 'items'] },
    CheckCanShareReply: { 1: ['i', 'can_share'] },
    ReportShareReq: { 1: ['i', 'shared'] },
    ReportShareReply: { 1: ['i', 'success'] },
    ClaimShareRewardReq: { 1: ['i', 'claimed'] },
    ClaimShareRewardReply: { 1: ['i', 'success'], 2: ['i', 'has_reward'], 3: ['rm:Item', 'items'] },
    ClaimIllustratedReq: { 1: ['i', 'only_claimable'] },
    ClaimIllustratedReply: {
        1: ['rm:Item', 'items'], 4: ['rm:Item', 'bonus_items'],
    },

    // ---- 好友 / 访问 ----
    FriendPlant: {
        1: ['i', 'dry_time_sec'], 2: ['i', 'weed_time_sec'], 3: ['i', 'insect_time_sec'],
        4: ['i', 'ripe_time_sec'], 5: ['i', 'ripe_fruit_id'], 6: ['i', 'steal_plant_num'],
        7: ['i', 'dry_num'], 8: ['i', 'weed_num'], 9: ['i', 'insect_num'],
    },
    GameFriend: {
        1: ['i', 'gid'], 2: ['s', 'open_id'], 3: ['s', 'name'], 5: ['s', 'remark'],
        6: ['i', 'level'], 9: ['m:FriendPlant', 'plant'],
    },
    FriendsReply: { 1: ['rm:GameFriend', 'game_friends'], 3: ['i', 'application_count'] },
    Application: { 1: ['i', 'gid'], 3: ['s', 'open_id'], 4: ['s', 'name'], 6: ['i', 'level'] },
    ApplicationsReply: { 1: ['rm:Application', 'applications'], 2: ['i', 'block_applications'] },
    AcceptFriendsReq: { 1: ['ri', 'friend_gids'] },
    AcceptFriendsReply: { 1: ['rm:GameFriend', 'friends'] },
    EnterReq: { 1: ['i', 'host_gid'], 2: ['i', 'reason'] },
    // 2026-11 新报文：Enter{1:host_gid,2:reason,3:0,7:会话token}
    EnterReq2: { 1: ['i', 'host_gid'], 2: ['i', 'reason'], 3: ['i', 'flag'], 7: ['s', 'token'] },
    LeaveReq2: { 1: ['i', 'host_gid'], 2: ['i', 'flag'] },
    GameFriendsReq: { 1: ['ri', 'gids'], 2: ['i', 'flag'] },
    EnterReply: { 1: ['m:Basic', 'basic'], 2: ['rm:LandInfo', 'lands'] },
    LeaveReq: { 1: ['i', 'host_gid'] },
};

const W = {
    varint: (v) => {
        const out = [];
        let x = Math.trunc(Number(v) || 0);
        if (x < 0) x = 0; // 本协议中不存在负数
        while (x > 127) { out.push((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
        out.push(x & 0x7f);
        return Buffer.from(out);
    },
    tag: (field, wire) => W.varint((field << 3) | wire),
};

function pbEncode(schemaName, obj) {
    const schema = S[schemaName];
    if (!schema) throw new Error('未知 protobuf 类型: ' + schemaName);
    const out = [];
    for (const fk of Object.keys(schema)) {
        const [type, name] = schema[fk];
        const field = Number(fk);
        const val = obj ? obj[name] : undefined;
        if (val === undefined || val === null) continue;
        if (type === 'i') {
            const num = Math.trunc(Number(val) || 0);
            if (num === 0) continue;
            out.push(W.tag(field, 0), W.varint(num));
        } else if (type === 's') {
            const b = Buffer.from(String(val), 'utf8');
            if (b.length === 0) continue;
            out.push(W.tag(field, 2), W.varint(b.length), b);
        } else if (type === 'b' || type === 'rb') {
            const b = Buffer.isBuffer(val) ? val : Buffer.from(val || []);
            out.push(W.tag(field, 2), W.varint(b.length), b);
        } else if (type === 'f') {
            const b = Buffer.allocUnsafe(4);
            b.writeFloatLE(Number(val) || 0, 0);
            out.push(W.tag(field, 5), b);
        } else if (type.startsWith('m:')) {
            const sub = pbEncode(type.slice(2), val);
            out.push(W.tag(field, 2), W.varint(sub.length), sub);
        } else if (type === 'ri') {
            const list = Array.isArray(val) ? val : [val];
            const body = [];
            for (const it of list) {
                const num = Math.trunc(Number(it) || 0);
                if (num === 0) continue;
                body.push(W.varint(num));
            }
            if (!body.length) continue;
            const packed = Buffer.concat(body);
            out.push(W.tag(field, 2), W.varint(packed.length), packed);
        } else if (type.startsWith('rm:')) {
            const list = Array.isArray(val) ? val : [val];
            for (const it of list) {
                if (!it) continue;
                const sub = pbEncode(type.slice(3), it);
                out.push(W.tag(field, 2), W.varint(sub.length), sub);
            }
        } else if (type.startsWith('map:')) {
            const vt = type.slice(4);
            const entries = Object.keys(val || {});
            for (const k of entries) {
                const v = val[k];
                const entryParts = [];
                entryParts.push(W.tag(1, 0), W.varint(Number(k) || 0));
                if (vt === 'i') {
                    const vv = Math.trunc(Number(v) || 0);
                    if (vv !== 0) entryParts.push(W.tag(2, 0), W.varint(vv));
                } else {
                    const b = Buffer.from(String(v || ''), 'utf8');
                    entryParts.push(W.tag(2, 2), W.varint(b.length), b);
                }
                const entry = Buffer.concat(entryParts);
                out.push(W.tag(field, 2), W.varint(entry.length), entry);
            }
        }
    }
    return Buffer.concat(out);
}

function pbReadVarint(buf, pos) {
    let shift = 0, val = 0, i = pos;
    while (i < buf.length) {
        const b = buf[i++];
        // 超过 2^53 的位忽略，本协议数值都在安全范围内
        if (shift < 53) val += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
        if ((b & 0x80) === 0) return [val, i];
    }
    return [val, i];
}

function pbDecode(schemaName, buf) {
    const schema = S[schemaName];
    if (!schema) throw new Error('未知 protobuf 类型: ' + schemaName);
    const byField = {};
    for (const fk of Object.keys(schema)) byField[fk] = schema[fk];
    const out = {};
    let pos = 0;
    while (pos < buf.length) {
        let key;
        [key, pos] = pbReadVarint(buf, pos);
        const field = key >>> 3;
        const wire = key & 7;
        const def = byField[field];
        if (!def) {
            // 未知字段：按 wire 类型跳过
            if (wire === 0) { [, pos] = pbReadVarint(buf, pos); }
            else if (wire === 1) pos += 8;
            else if (wire === 2) { let len; [len, pos] = pbReadVarint(buf, pos); pos += len; }
            else if (wire === 5) pos += 4;
            else break;
            continue;
        }
        const [type, name] = def;
        if (type === 'i') {
            let v; [v, pos] = pbReadVarint(buf, pos);
            out[name] = v;
        } else if (type === 'ri') {
            if (wire === 2) {
                let len; [len, pos] = pbReadVarint(buf, pos);
                const end = pos + len;
                const arr = out[name] || (out[name] = []);
                while (pos < end) { let v; [v, pos] = pbReadVarint(buf, pos); arr.push(v); }
            } else {
                let v; [v, pos] = pbReadVarint(buf, pos);
                (out[name] || (out[name] = [])).push(v);
            }
        } else if (type === 's' || type === 'b' || type === 'rb') {
            let len; [len, pos] = pbReadVarint(buf, pos);
            const raw = buf.slice(pos, pos + len); pos += len;
            if (type === 's') out[name] = raw.toString('utf8');
            else if (type === 'rb') (out[name] || (out[name] = [])).push(raw);
            else out[name] = raw;
        } else if (type === 'f') {
            out[name] = buf.readFloatLE(pos); pos += 4;
        } else if (type.startsWith('m:')) {
            let len; [len, pos] = pbReadVarint(buf, pos);
            out[name] = pbDecode(type.slice(2), buf.slice(pos, pos + len)); pos += len;
        } else if (type.startsWith('rm:')) {
            let len; [len, pos] = pbReadVarint(buf, pos);
            const sub = pbDecode(type.slice(3), buf.slice(pos, pos + len)); pos += len;
            (out[name] || (out[name] = [])).push(sub);
        } else if (type.startsWith('map:')) {
            let len; [len, pos] = pbReadVarint(buf, pos);
            const entry = pbDecode('MapEntry', buf.slice(pos, pos + len)); pos += len;
            const map = out[name] || (out[name] = {});
            map[entry.key] = entry.value;
        }
    }
    return out;
}
S.MapEntry = { 1: ['i', 'key'], 2: ['i', 'value'] };
Object.assign(S, require('./ranch').schemas);


// ============================================================================
// 四、载荷加密（tsdk.wasm，官方客户端用于 GateMessage.body 的混淆）
//     WASM 不随源码分发；通过 QQFARM_WASM_FILE 指定本地文件
// ============================================================================
// Supply a separately obtained runtime module through QQFARM_WASM_FILE.

let wasm = null;
let wasmInit = null;

async function initCrypto() {
    if (wasmInit) return wasmInit;
    wasmInit = (async () => {
        const candidates = process.env.QQFARM_WASM_FILE ? [process.env.QQFARM_WASM_FILE] : [
            path.join(__dirname, 'runtime', 'tsdk.wasm'),
            path.join(__dirname, 'tsdk.wasm'),
            path.join(process.cwd(), 'tsdk.wasm'),
        ];
        let bytes = null;
        for (const p of candidates) {
            try {
                if (p && fs.existsSync(p)) { bytes = fs.readFileSync(p); logDbg('使用外部 tsdk.wasm: ' + p); break; }
            } catch (_) { /* ignore */ }
        }
        if (!bytes) throw new Error('缺少外部 tsdk.wasm；请设置 QQFARM_WASM_FILE，详见 README.md。');

        const importObject = { a: {} };
        for (const k of 'abcdefghijklmnopqrstu') importObject.a[k] = () => 0;
        const { instance } = await WebAssembly.instantiate(bytes, importObject);
        const ex = instance.exports;
        try { ex.E(); } catch (_) { /* init_runtime 有的版本没有 */ }
        wasm = {
            mem: ex.v,
            alloc: ex.z,
            free: ex.A,
            enc: ex.J,
            dec: ex.K,
        };
        logDbg('tsdk.wasm 初始化完成');
        return wasm;
    })();
    return wasmInit;
}

function wasmTransform(buf, fn) {
    if (!buf || buf.length === 0) return Buffer.alloc(0);
    const ptr = wasm.alloc(buf.length);
    new Uint8Array(wasm.mem.buffer).set(buf, ptr);
    fn(ptr, buf.length);
    const out = Buffer.from(new Uint8Array(wasm.mem.buffer, ptr, buf.length));
    wasm.free(ptr);
    return out;
}
function encryptBody(buf) { return wasmTransform(buf, wasm.enc); }
function decryptBody(buf) { return wasmTransform(buf, wasm.dec); }

// ============================================================================
// 五、内置 WebSocket 客户端（无第三方依赖；已安装 ws 时优先用 ws）
// ============================================================================
class MiniWS extends EventEmitter {
    constructor(url, opts = {}) {
        super();
        this.url = url;
        this.opts = opts;
        this.socket = null;
        this.readyState = 0; // 0 connecting 1 open 2 closing 3 closed
        this.buf = Buffer.alloc(0);
        this.handshakeDone = false;
        this.fragOpcode = 0;
        this.fragBuf = Buffer.alloc(0);
        this.pingTimer = null;
    }

    connect() {
        const u = new URL(this.url);
        const isTLS = u.protocol === 'wss:' || u.protocol === 'https:';
        const port = Number(u.port) || (isTLS ? 443 : 80);
        const host = u.hostname;
        const reqPath = (u.pathname || '/') + (u.search || '');
        const key = crypto.randomBytes(16).toString('base64');

        const headers = Object.assign({
            'Host': u.host,
            'Upgrade': 'websocket',
            'Connection': 'Upgrade',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13',
            'User-Agent': UA_MINI,
            'Origin': `${isTLS ? 'https' : 'http'}://${u.host}`,
        }, this.opts.headers || {});

        const head = `GET ${reqPath} HTTP/1.1\r\n` +
            Object.keys(headers).map(k => `${k}: ${headers[k]}`).join('\r\n') + '\r\n\r\n';

        const onConnect = () => {
            this.socket.write(Buffer.from(head, 'binary'));
        };

        if (isTLS) {
            this.socket = tls.connect({
                host, port, servername: host,
                rejectUnauthorized: !process.env.QQFARM_INSECURE,
            }, onConnect);
        } else {
            this.socket = net.connect({ host, port }, onConnect);
        }
        this.socket.setNoDelay(true);
        this.socket.setTimeout(0);
        this.socket.on('data', d => this._onData(d));
        this.socket.on('error', e => {
            this.readyState = 3;
            this.emit('error', e);
        });
        this.socket.on('close', () => {
            const wasOpen = this.readyState === 1;
            this.readyState = 3;
            if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
            this.emit('close', wasOpen ? 1006 : 1006, Buffer.alloc(0));
        });
        return this;
    }

    _onData(chunk) {
        if (this._httpError) {                    // 已在等错误体，继续收集
            this._httpError.body = (this._httpError.body || '') + chunk.slice(0, 400).toString('utf8');
            return;
        }
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
        if (!this.handshakeDone) {
            const idx = this.buf.indexOf('\r\n\r\n');
            if (idx < 0) return;
            const headText = this.buf.slice(0, idx).toString('binary');
            const rest = this.buf.slice(idx + 4);
            this.buf = rest;
            const firstLine = headText.split('\r\n')[0] || '';
            const m = firstLine.match(/HTTP\/1\.[01]\s+(\d{3})/);
            const code = m ? Number(m[1]) : 0;
            if (code !== 101) {
                // 非 101：把响应体（通常是 "missing openid parameter" 之类的纯文本）也带出来
                this._httpError = { code, body: rest.slice(0, 400).toString('utf8') };
                const finish = () => {
                    const err = new Error(`Unexpected server response: ${this._httpError.code}` +
                        (this._httpError.body ? ` (${this._httpError.body.trim().slice(0, 160)})` : ''));
                    err.httpCode = this._httpError.code;
                    err.body = this._httpError.body;
                    this.readyState = 3;
                    try { this.socket.destroy(); } catch (_) { }
                    this.emit('error', err);
                };
                // 给响应体 150ms 到达时间再报错
                setTimeout(finish, 150);
                return;
            }
            this.handshakeDone = true;
            this.readyState = 1;
            this.emit('open');
        }
        this._drainFrames();
    }

    _drainFrames() {
        for (;;) {
            if (this.buf.length < 2) return;
            const b0 = this.buf[0];
            const b1 = this.buf[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let off = 2;
            if (len === 126) {
                if (this.buf.length < off + 2) return;
                len = this.buf.readUInt16BE(off); off += 2;
            } else if (len === 127) {
                if (this.buf.length < off + 8) return;
                const hi = this.buf.readUInt32BE(off);
                const lo = this.buf.readUInt32BE(off + 4);
                len = hi * 4294967296 + lo; off += 8;
            }
            let mask = null;
            if (masked) {
                if (this.buf.length < off + 4) return;
                mask = this.buf.slice(off, off + 4); off += 4;
            }
            if (this.buf.length < off + len) return;
            let payload = this.buf.slice(off, off + len);
            this.buf = this.buf.slice(off + len);
            if (mask) {
                const copy = Buffer.from(payload);
                for (let i = 0; i < copy.length; i++) copy[i] ^= mask[i & 3];
                payload = copy;
            }
            if (opcode === 0x9) { this._sendFrame(0xA, payload); continue; }   // ping -> pong
            if (opcode === 0xA) { continue; }                                   // pong
            if (opcode === 0x8) {
                const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
                const reason = payload.length > 2 ? payload.slice(2).toString('utf8') : '';
                this.readyState = 3;
                try { this.socket.end(); } catch (_) { }
                this.emit('close', code, Buffer.from(reason));
                return;
            }
            if (opcode === 0x0) {
                this.fragBuf = Buffer.concat([this.fragBuf, payload]);
                if (fin) {
                    const data = this.fragBuf; this.fragBuf = Buffer.alloc(0);
                    this.emit('message', data, this.fragOpcode === 0x1);
                }
                continue;
            }
            if (opcode === 0x1 || opcode === 0x2) {
                if (!fin) { this.fragOpcode = opcode; this.fragBuf = payload; continue; }
                this.emit('message', payload, opcode === 0x1);
                continue;
            }
        }
    }

    _sendFrame(opcode, payload) {
        if (!this.socket || this.readyState !== 1) return false;
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
        const mask = crypto.randomBytes(4);
        const len = data.length;
        let head;
        if (len < 126) {
            head = Buffer.alloc(2);
            head[1] = 0x80 | len;
        } else if (len < 65536) {
            head = Buffer.alloc(4);
            head[1] = 0x80 | 126;
            head.writeUInt16BE(len, 2);
        } else {
            head = Buffer.alloc(10);
            head[1] = 0x80 | 127;
            const hi = Math.floor(len / 4294967296);
            const lo = len % 4294967296;
            head.writeUInt32BE(hi, 2);
            head.writeUInt32BE(lo, 6);
        }
        head[0] = 0x80 | opcode;
        const masked = Buffer.from(data);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
        try {
            this.socket.write(Buffer.concat([head, mask, masked]));
            return true;
        } catch (_) {
            return false;
        }
    }

    send(data) { return this._sendFrame(0x2, data); }

    close() {
        if (this.readyState === 1) {
            const body = Buffer.alloc(2);
            body.writeUInt16BE(1000, 0);
            this._sendFrame(0x8, body);
        }
        this.readyState = 2;
        try { this.socket && this.socket.end(); } catch (_) { }
    }
}

let WSImpl = null;
function getWSClass() {
    if (WSImpl) return WSImpl;
    try {
        // 面板里有 ws 就用 ws（更稳），没有就用内置实现
        const m = require('ws');
        if (typeof m === 'function') { WSImpl = m; logDbg('使用 ws 模块'); return WSImpl; }
    } catch (_) { /* ignore */ }
    WSImpl = MiniWS;
    logDbg('使用内置 WebSocket 实现');
    return WSImpl;
}

function createWS(url, opts) {
    const Cls = getWSClass();
    const ws = new Cls(url, opts || {});
    if (Cls === MiniWS) {
        ws.connect();
    } else {
        ws.binaryType = 'nodebuffer';
    }
    return ws;
}

// ============================================================================
// 六、网关客户端（GateMessage 组包 / 心跳 / 重连 / 推送分发）
// ============================================================================
const SVC = {
    user: 'gamepb.userpb.UserService',
    plant: 'gamepb.plantpb.PlantService',
    item: 'gamepb.itempb.ItemService',
    shop: 'gamepb.shoppb.ShopService',
    task: 'gamepb.taskpb.TaskService',
    email: 'gamepb.emailpb.EmailService',
    friend: 'gamepb.friendpb.FriendService',
    visit: 'gamepb.visitpb.VisitService',
    mall: 'gamepb.mallpb.MallService',
    redpacket: 'gamepb.redpacketpb.RedPacketService',
    vip: 'gamepb.qqvippb.QQVipService',
    share: 'gamepb.sharepb.ShareService',
    illustrated: 'gamepb.illustratedpb.IllustratedService',
};

class FarmClient extends EventEmitter {
    constructor(code, index, urlOverride, openid) {
        super();
        this.code = code;
        this.index = index || 1;
        this.urlOverride = urlOverride || '';
        this.openid = openid || '';
        this.ws = null;
        this.clientSeq = 1;
        this.serverSeq = 0;
        this.pending = new Map();
        this.user = { gid: 0, name: '', level: 0, gold: 0, exp: 0 };
        this.timeOffset = 0;
        this.heartbeatTimer = null;
        this.loggedIn = false;
        this.closedByUser = false;
        this.reconnects = 0;
        this.lastPongAt = Date.now();
        this.stats = newStats();
    }

    tag() { return this.user.name ? `${this.user.name}` : `账号${this.index}`; }

    serverNowSec() { return Math.floor((Date.now() + this.timeOffset) / 1000); }

    buildUrl() {
        if (!this.openid) this.openid = CFG.openid || '';
        if (!this.openid && typeof loadSavedOpenid === 'function') {
            const saved = loadSavedOpenid();
            if (saved) { this.openid = saved; logDbg('使用本地保存的 openid'); }
        }
        const oid = this.openid;
        // 1) 整条 URL 直连（抓包里那条，含 openid 等所有参数，最稳）
        if (this.urlOverride) {
            let u = this.urlOverride;
            if (oid && !/[?&](openid|openID)=/.test(u)) {
                u += (u.includes('?') ? '&' : '?') + 'openid=' + encodeURIComponent(oid) +
                    '&openID=' + encodeURIComponent(oid);
            }
            return u;
        }
        // 2) 自己拼：与真实客户端完全一致（os, ver, code, platform，不带 openid）
        const p = new URLSearchParams();
        p.set('os', CFG.osType);
        p.set('ver', CFG.version);
        p.set('code', this.code || '');
        p.set('platform', CFG.platform);
        return `${CFG.serverUrl}?${p.toString()}`;
    }

    connect() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const url = this.buildUrl();
            logDbg('连接网关: ' + url.replace(/code=[^&]+/, 'code=***'), this.tag());
            let ws;
            try {
                ws = createWS(url, { headers: { 'User-Agent': UA_MINI, 'Origin': 'https://gate-obt.nqf.qq.com' } });
            } catch (e) {
                reject(e); return;
            }
            this.ws = ws;
            const onOpen = () => {
                this.emit('open');
            };
            const onMessage = (data) => {
                this._onFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
            };
            const onError = (err) => {
                if (!settled) {
                    settled = true;
                    reject(err);
                } else {
                    logWarn('连接错误: ' + (err && err.message), this.tag());
                }
            };
            if (typeof ws.on === 'function') {
                ws.on('open', onOpen);
                ws.on('message', onMessage);
                ws.on('error', onError);
                ws.on('close', (code, reason) => this._onClose(code, reason));
            } else {
                ws.onopen = onOpen;
                ws.onmessage = ev => onMessage(ev.data);
                ws.onerror = onError;
                ws.onclose = ev => this._onClose(ev.code, ev.reason);
            }
            // 登录成功后再 resolve
            const onLogin = () => {
                if (settled) return;
                settled = true;
                this.removeListener('login', onLogin);
                this.removeListener('login-failed', onFail);
                resolve(this.user);
            };
            const onFail = (err) => {
                if (settled) return;
                settled = true;
                this.removeListener('login', onLogin);
                this.removeListener('login-failed', onFail);
                reject(err instanceof Error ? err : new Error(String(err && err.message || '登录失败')));
            };
            this.on('login', onLogin);
            this.on('login-failed', onFail);
            setTimeout(() => {
                if (!settled) { settled = true; reject(new Error('登录超时')); }
            }, Math.max(20000, CFG.timeout * 2));
            ws.on('open', () => this._sendLogin());
        });
    }

    _onClose(code, reason) {
        this.loggedIn = false;
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
        for (const [, cb] of this.pending) {
            try { cb.reject(new Error('连接已断开')); } catch (_) { }
        }
        this.pending.clear();
        logWarn(`网关连接关闭 code=${code}${reason ? ' ' + String(reason) : ''}`, this.tag());
        this.emit('closed', code);
        if (!this.closedByUser && this.reconnects < 6) {
            this.reconnects += 1;
            const delay = Math.min(60000, 3000 * this.reconnects);
            logWarn(`${delay / 1000}s 后自动重连（第 ${this.reconnects} 次）`, this.tag());
            setTimeout(() => {
                if (this.closedByUser) return;
                this.connect().then(() => {
                    this.reconnects = 0;
                    this.emit('relogin');
                }).catch(e => {
                    logErr('重连失败: ' + e.message, this.tag());
                    if (this.reconnects >= 6 && typeof notifyDrop === 'function') {
                        notifyDrop('❌ QQ农场重连失败', `${this.tag()} 重连 ${this.reconnects} 次都失败：${e.message}\n需要重新抓 code`);
                    }
                });
            }, delay);
        } else if (!this.closedByUser && this.reconnects >= 6 && typeof notifyDrop === 'function') {
            notifyDrop('❌ QQ农场连接断开', `${this.tag()} 重连 6 次仍失败，已停止\n需要重新抓 code`);
        }
    }

    async _sendLogin() {
        // 与真实客户端 1:1 对齐：PlayerLogin + 新字段（取自 2026-11-22 抓包）
        this.sessionId = randomInt32();
        this.sessionToken = randomHex(32);
        const body = pbEncode('LoginReq', {
            session_id: this.sessionId,
            open_id: this.openid || CFG.openid || '',
            device_info: {
                client_version: CFG.version,
                sys_software: CFG.osType === 'Android' ? 'Android 14' : 'iOS 16.6',
                network: 'wifi',
                memory: 3647,
                device_id: CFG.osType === 'Android' ? 'Pixel 7<google,panther>' : 'iPhone 13<iPhone14,5>',
            },
            telecom_oper: 103,
            screen: '1007',
            report_data: { minigame_channel: 'other-qq' },
            sign: this.sessionToken,
        });
        try {
            const { body: replyBody } = await this.call(SVC.user, 'PlayerLogin', body, 20000);
            const reply = pbDecode('LoginReply', replyBody);
            if (reply.basic) {
                this.user.gid = n(reply.basic.gid);
                this.user.name = reply.basic.name || '';
                this.user.level = n(reply.basic.level);
                this.user.gold = n(reply.basic.gold);
                this.user.exp = n(reply.basic.exp);
            }
            if (reply.time_now_millis) this.timeOffset = n(reply.time_now_millis) - Date.now();
            // 服务端会下发游戏 open_id，存为备用值（优先仍用登录用的 openid）
            const openId = reply.basic && reply.basic.open_id ? String(reply.basic.open_id) : '';
            if (openId && !this.openid && !CFG.openid) {
                this.openid = openId;
                CFG.openid = openId;
                if (typeof saveSavedOpenid === 'function' && saveSavedOpenid(openId, { from: 'login' })) {
                    log('已记录备用 openid', this.tag());
                }
            }
            this.loggedIn = true;
            this.lastPongAt = Date.now();
            this._startHeartbeat();
            logOk(`登录成功 ${this.user.name} Lv${this.user.level} 金币${this.user.gold} (GID ${this.user.gid})`, this.tag());
            this.emit('login', this.user);
        } catch (e) {
            logErr('登录失败: ' + e.message, this.tag());
            this.emit('login-failed', e);
            this.closedByUser = true;
            try { this.ws && this.ws.close && this.ws.close(); } catch (_) { }
        }
    }

    _startHeartbeat() {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(async () => {
            if (!this.loggedIn) return;
            if (Date.now() - this.lastPongAt > 90000) {
                logWarn('心跳超时，主动重连', this.tag());
                try { abortStalledConnection(this.ws); } catch (_) { }
                return;
            }
            try {
                const body = pbEncode('HeartbeatReq', { gid: this.user.gid, client_version: CFG.version });
                const { body: rb } = await this.call(SVC.user, 'Heartbeat', body, 12000);
                this.lastPongAt = Date.now();
                const r = pbDecode('HeartbeatReply', rb);
                if (r.server_time) this.timeOffset = n(r.server_time) - Date.now();
            } catch (e) {
                logDbg('心跳异常: ' + e.message, this.tag());
            }
        }, 25000);
    }

    _wrap(service, method, bodyBuf, seq) {
        return pbEncode('Gate', {
            meta: {
                service_name: service,
                method_name: method,
                message_type: 1,
                client_seq: seq,
                server_seq: this.serverSeq,
            },
            body: bodyBuf,
        });
    }

    call(service, method, plainBody, timeout) {
        return new Promise((resolve, reject) => {
            if (!this.ws) { reject(new Error('未连接')); return; }
            const seq = this.clientSeq++;
            let payload;
            try {
                const enc = encryptBody(Buffer.isBuffer(plainBody) ? plainBody : Buffer.alloc(0));
                payload = this._wrap(service, method, enc, seq);
            } catch (e) { reject(e); return; }
            const timer = setTimeout(() => {
                if (this.pending.has(seq)) {
                    this.pending.delete(seq);
                    reject(new Error(`${service.split('.').pop()}/${method} 超时`));
                }
            }, timeout || CFG.timeout);
            this.pending.set(seq, {
                resolve: (v) => { clearTimeout(timer); resolve(v); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
            try {
                this.ws.send(payload);
            } catch (e) {
                this.pending.delete(seq);
                clearTimeout(timer);
                reject(e);
            }
        });
    }

    _onFrame(buf) {
        let msg;
        try {
            msg = pbDecode('Gate', buf);
        } catch (e) {
            logDbg('解包失败: ' + e.message, this.tag());
            return;
        }
        const meta = msg.meta || {};
        if (meta.server_seq && n(meta.server_seq) > this.serverSeq) this.serverSeq = n(meta.server_seq);
        const mtype = n(meta.message_type);
        if (mtype === 3) { this._onNotify(msg.body); return; }
        if (mtype === 2) {
            const seq = n(meta.client_seq);
            const cb = this.pending.get(seq);
            const errCode = n(meta.error_code);
            if (cb) {
                this.pending.delete(seq);
                if (errCode !== 0) cb.reject(new Error(`${meta.service_name}/${meta.method_name} code=${errCode} ${meta.error_message || ''}`));
                else cb.resolve({ body: msg.body || Buffer.alloc(0), meta });
            } else if (errCode !== 0) {
                logDbg(`未匹配响应 ${meta.service_name}/${meta.method_name} code=${errCode}`, this.tag());
            }
        }
    }

    _onNotify(bodyBuf) {
        if (!bodyBuf || !bodyBuf.length) return;
        let ev;
        try { ev = pbDecode('Event', bodyBuf); } catch (_) { return; }
        const type = ev.message_type || '';
        if (type.indexOf('Kickout') >= 0) {
            let k = {};
            try { k = pbDecode('Kickout', ev.body); } catch (_) { }
            const reason = k.reason_message || '未知原因';
            logErr('被踢下线: ' + reason, this.tag());
            this.closedByUser = true;
            if (typeof notifyDrop === 'function') {
                notifyDrop('⚠️ QQ农场被踢下线', `${this.tag()}：${reason}\n（正常情况：另一台设备打开了游戏，或服务端要求重新登录）\n需要重新抓 code`);
            }
            // 登录握手阶段就被踢（如"客户端版本过低"），直接判定登录失败，不要干等超时
            if (!this.loggedIn) this.emit('login-failed', new Error('Kickout: ' + reason));
            this.emit('kickout', { reason });
        } else if (type.indexOf('LandsNotify') >= 0) {
            let ln = {};
            try { ln = pbDecode('LandsNotify', ev.body); } catch (_) { }
            this.emit('lands', ln);
        } else if (type.indexOf('ItemNotify') >= 0) {
            let it = {};
            try { it = pbDecode('ItemNotify', ev.body); } catch (_) { }
            for (const chg of (it.items || [])) {
                const item = chg.item || {};
                const id = n(item.id);
                if (id === 1101) { this.user.exp = n(item.count) || this.user.exp + n(chg.delta); }
                else if (id === 1 || id === 1001) { this.user.gold = n(item.count) || this.user.gold + n(chg.delta); }
            }
        } else if (type.indexOf('BasicNotify') >= 0) {
            let bn = {};
            try { bn = pbDecode('BasicNotify', ev.body); } catch (_) { }
            const b = bn.basic || {};
            if (n(b.level)) this.user.level = n(b.level);
            if (n(b.gold)) this.user.gold = n(b.gold);
            if (n(b.exp)) this.user.exp = n(b.exp);
        }
    }

    close() {
        this.closedByUser = true;
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
        try { this.ws && this.ws.close && this.ws.close(); } catch (_) { }
        this.ws = null;
    }
}

function randomInt32() {
    return crypto.randomInt(1, 2147483647);
}
function randomHex(len) {
    let s = '';
    const hex = '0123456789abcdef';
    for (let i = 0; i < len; i++) s += hex[Math.floor(Math.random() * 16)];
    return s;
}

function newStats() {    return {
        harvest: 0, plant: 0, water: 0, weed: 0, insect: 0, dead: 0,
        steal: 0, help: 0, bad: 0, task: 0, email: 0, gift: 0,
        share: 0, vip: 0, monthcard: 0, redpacket: 0, illustrated: 0,
        sell: 0, sellGold: 0, fertile: 0, friends: 0, levelUp: 0,
        gold0: 0, exp0: 0,
    };
}


// ============================================================================
// 七、作物静态表（来自客户端 Plant.json：seed_id, 名称, 果实id, 果实数,
//     经验, 所需土地等级, 季数, 总生长秒数, 占地尺寸）
// ============================================================================
const PLANT_ROWS = [[20001,"草莓",40001,200,784,38,1,28800,0],[20002,"白萝卜",40002,5,1,1,1,60,0],[20003,"胡萝卜",40003,10,2,2,1,120,0],[20004,"玉米",40004,40,82,8,1,4800,0],[20005,"土豆",40005,60,128,10,1,7200,0],[20006,"茄子",40006,200,544,14,1,28800,0],[20007,"番茄",40007,200,576,18,1,28800,0],[20008,"豌豆",40008,200,608,22,1,28800,0],[20009,"辣椒",40009,200,688,30,1,28800,0],[20010,"南瓜",40010,200,736,34,1,28800,0],[20011,"苹果",40011,200,1176,39,1,43200,0],[20013,"葡萄",40013,200,1016,54,1,28800,0],[20014,"西瓜",40014,200,896,46,1,28800,0],[20015,"香蕉",40015,200,2688,48,1,86400,0],[20016,"菠萝蜜",40016,200,867,134,2,14400,0],[20018,"桃子",40018,200,952,50,1,28800,0],[20019,"橙子",40019,200,2856,52,1,86400,0],[20022,"鳄梨",40022,200,2601,138,2,43200,0],[20023,"石榴",40023,200,1080,58,1,28800,0],[20025,"银杏树苗",40025,24,720,200,2,28800,0],[20026,"柚子",40026,200,3240,60,1,86400,0],[20027,"菠萝",40027,200,858,62,2,28800,0],[20029,"椰子",40029,200,456,65,2,14400,0],[20031,"葫芦",40031,200,2736,68,2,86400,0],[20033,"火龙果",40033,200,2880,72,2,86400,0],[20034,"樱桃",40034,200,1020,74,2,28800,0],[20035,"荔枝",40035,200,3060,76,2,86400,0],[20036,"箬竹",40036,200,1287,63,2,43200,0],[20037,"莲藕",40037,200,912,23,1,43200,0],[20038,"木瓜",40038,200,1074,78,2,28800,0],[20039,"杨桃",40039,200,567,81,2,14400,0],[20041,"红玫瑰",40041,200,1824,24,1,86400,0],[20042,"柠檬",40042,200,3402,84,2,86400,0],[20043,"无花果",40043,200,2574,64,2,86400,0],[20044,"丝瓜",40044,200,1524,55,1,43200,0],[20045,"猕猴桃",40045,200,480,69,2,14400,0],[20046,"爱心果",40046,96,3840,202,2,28800,2],[20047,"甘蔗",40047,200,1428,51,1,43200,0],[20048,"杨梅",40048,200,1194,86,2,28800,0],[20049,"花生",40049,200,912,66,2,28800,0],[20050,"蘑菇",40050,200,429,61,2,14400,0],[20051,"红枣",40051,200,816,15,1,43200,0],[20052,"金针菇",40052,200,1368,67,2,43200,0],[20053,"桂圆",40053,200,1611,79,2,43200,0],[20054,"梨",40054,200,960,70,2,28800,0],[20055,"枇杷",40055,200,510,73,2,14400,0],[20056,"哈密瓜",40056,200,1134,82,2,28800,0],[20057,"芒果",40057,200,597,85,2,14400,0],[20058,"榴莲",40058,200,1791,87,2,43200,0],[20059,"大白菜",40059,20,5,3,1,300,0],[20060,"水稻",40060,30,41,6,1,2400,0],[20061,"小麦",40061,40,62,7,1,3600,0],[20062,"四叶草",40062,200,2352,40,1,86400,0],[20063,"苦瓜",40063,200,1980,95,2,43200,0],[20064,"大葱",40064,30,20,5,1,1200,0],[20065,"大蒜",40065,20,10,4,1,600,0],[20066,"鲜姜",40066,60,106,9,1,6000,0],[20067,"香瓜",40067,200,537,77,2,14400,0],[20068,"冬瓜",40068,200,693,97,2,14400,0],[20070,"黄豆",40070,200,1344,47,1,43200,0],[20071,"小白菜",40071,80,160,11,1,9000,0],[20072,"榛子",40072,200,3048,56,1,86400,0],[20073,"菠菜",40073,200,392,37,1,14400,0],[20074,"金桔",40074,200,4158,100,2,86400,0],[20075,"桑葚",40075,200,1701,83,2,43200,0],[20076,"山竹",40076,200,3762,92,2,86400,0],[20077,"蓝莓",40077,200,1254,90,2,28800,0],[20078,"杏子",40078,200,2079,99,2,43200,0],[20079,"番石榴",40079,200,3582,88,2,86400,0],[20080,"月柿",40080,200,3222,80,2,86400,0],[20083,"红毛丹",40083,200,726,102,2,14400,0],[20084,"芭蕉",40084,200,2178,106,2,43200,0],[20085,"番荔枝",40085,200,762,110,2,14400,0],[20086,"橄榄",40086,200,2286,114,2,43200,0],[20087,"百香果",40087,200,795,118,2,14400,0],[20088,"灯笼果",40088,200,2385,122,2,43200,0],[20089,"芦荟",40089,200,831,126,2,14400,0],[20090,"薄荷",40090,200,2493,130,2,43200,0],[20091,"山楂",40091,200,2208,36,1,86400,0],[20095,"栗子",40095,200,1620,59,1,43200,0],[20096,"生菜",40096,80,192,12,1,10800,0],[20097,"黄瓜",40097,200,1032,31,1,43200,0],[20098,"花菜",40098,200,864,19,1,43200,0],[20099,"油菜",40099,200,272,13,1,14400,0],[20100,"竹笋",40100,200,476,49,1,14400,0],[20103,"天香百合",40103,200,368,33,1,14400,0],[20104,"非洲菊",40104,200,420,41,1,14400,0],[20105,"小雏菊",40105,200,304,21,1,14400,0],[20109,"蝴蝶兰",40109,24,720,200,2,28800,0],[20110,"满天星",40110,200,648,26,1,28800,0],[20112,"风信子",40112,24,720,200,2,28800,0],[20116,"曼陀罗华",40116,200,660,93,2,14400,0],[20120,"蒲公英",40120,200,1632,16,1,86400,0],[20121,"蔷薇",40121,24,720,200,2,28800,0],[20126,"曼珠沙华",40126,200,1320,94,2,28800,0],[20128,"茉莉花",40128,200,508,53,1,14400,0],[20135,"火绒草",40135,200,840,42,1,28800,0],[20141,"花香根鸢尾",40141,200,1260,43,1,43200,0],[20142,"虞美人",40142,200,2520,44,1,86400,0],[20143,"含羞草",40143,200,972,27,1,43200,0],[20145,"向日葵",40145,200,448,45,1,14400,0],[20147,"牵牛花",40147,200,1944,28,1,86400,0],[20161,"秋菊（黄色）",40161,200,324,25,1,14400,0],[20162,"秋菊（红色）",40162,200,344,29,1,14400,0],[20201,"天山雪莲",40201,200,4770,124,2,86400,0],[20202,"金边灵芝",40202,200,1662,128,2,28800,0],[20204,"人参",40204,200,1734,136,2,28800,0],[20218,"瓶子树",40218,200,627,89,2,14400,0],[20220,"猪笼草",40220,200,1881,91,2,43200,0],[20221,"天堂鸟",40221,200,3960,96,2,86400,0],[20222,"豹皮花",40222,200,1386,98,2,28800,0],[20224,"昙花",40224,24,840,201,2,28800,0],[20225,"宝华玉兰",40225,200,1452,104,2,28800,0],[20226,"依米花",40226,200,4356,108,2,86400,0],[20227,"大王花",40227,200,1524,112,2,28800,0],[20228,"人参果",40228,200,4572,116,2,86400,0],[20229,"何首乌",40229,200,4986,132,2,86400,0],[20235,"金花茶",40235,200,1590,120,2,28800,0],[20242,"似血杜鹃",40242,200,5202,140,2,86400,0],[20249,"荷包牡丹",40249,24,840,201,2,28800,0],[20259,"银莲花",40259,200,288,17,1,14400,0],[20305,"韭菜",40305,200,1728,20,1,86400,0],[20306,"芹菜",40306,200,2064,32,1,86400,0],[20308,"核桃",40308,200,1104,35,1,43200,0],[20396,"迎春花",40396,200,540,57,1,14400,0],[20413,"李子",40413,200,1530,75,2,43200,0],[20442,"睡莲",40442,200,1440,71,2,43200,0],[21542,"新春红包",41542,20,688,30,1,28800,0],[29998,"哈哈南瓜",40416,50,1,31,1,86400,2]];
const PLANT_BY_SEED = new Map();
const FRUIT_SET = new Set();
const PLANT_BY_FRUIT = new Map();
for (const r of PLANT_ROWS) {
    const rec = {
        seedId: r[0], name: r[1], fruitId: r[2], fruitCount: r[3],
        exp: r[4], level: r[5], seasons: r[6], growSec: r[7], size: r[8] || 1,
    };
    PLANT_BY_SEED.set(rec.seedId, rec);
    if (rec.fruitId) { FRUIT_SET.add(rec.fruitId); PLANT_BY_FRUIT.set(rec.fruitId, rec); }
}
// Confirmed fruit IDs from the successful 2026-11-30 client Sell capture.
for (const id of [40522, 40307, 40132, 40396, 40202, 46032, 40187, 40145]) FRUIT_SET.add(id);
function plantNameBySeed(seedId) {
    const p = PLANT_BY_SEED.get(n(seedId));
    return p ? p.name : `#${seedId}`;
}
function plantNameByFruit(fruitId) {
    const p = PLANT_BY_FRUIT.get(n(fruitId));
    return p ? p.name : `#${fruitId}`;
}

// ============================================================================
// 八、业务接口封装
// ============================================================================
async function api(client, service, method, reqType, obj, replyType, timeout) {
    const body = reqType ? pbEncode(reqType, obj || {}) : Buffer.alloc(0);
    const { body: rb } = await client.call(service, method, body, timeout);
    if (!replyType) return null;
    if (!rb || rb.length === 0) return {};
    return pbDecode(replyType, rb);
}

// ---------- 农场 ----------
async function getLands(client, hostGid) {
    const r = await api(client, SVC.plant, 'AllLands', 'AllLandsReq', { host_gid: hostGid || 0 }, 'LandsReply');
    return r.lands || [];
}

function pickPhase(plant, nowSec) {
    const phases = (plant && plant.phases) || [];
    if (!phases.length) return null;
    let best = null;
    for (const p of phases) {
        if (n(p.begin_time) > 0 && n(p.begin_time) <= nowSec) {
            if (!best || n(p.begin_time) >= n(best.begin_time)) best = p;
        }
    }
    return best || phases[0];
}

function fertsOf(plant) {
    const used = {};
    for (const p of ((plant && plant.phases) || [])) {
        const m = p.ferts_used || {};
        for (const k of Object.keys(m)) used[k] = (used[k] || 0) + n(m[k]);
    }
    return used;
}

function analyzeLands(client, lands) {
    const nowSec = client.serverNowSec();
    const res = {
        harvest: [], water: [], weed: [], insect: [], dead: [], empty: [], growing: [],
        fertilizerNormal: [], fertilizerOrganic: [], detail: [],
    };
    for (const land of lands) {
        const id = n(land.id);
        if (!land.unlocked) continue;
        if (n(land.master_land_id) > 0) continue;           // 合并地块的子块，跳过
        const plant = land.plant;
        if (!plant || !plant.id || !((plant.phases || []).length)) {
            res.empty.push(id);
            continue;
        }
        const cur = pickPhase(plant, nowSec);
        if (!cur) { res.empty.push(id); continue; }
        const phase = n(cur.phase);
        const pname = plantNameBySeed(n(plant.id)) || plant.name || '';
        if (phase === PHASE.DEAD) { res.dead.push(id); continue; }
        if (phase === PHASE.MATURE) {
            res.harvest.push(id);
            res.detail.push({ id, pname, phase: '成熟' });
            continue;
        }
        // 缺水
        if (n(plant.dry_num) > 0 || (n(cur.dry_time) > 0 && n(cur.dry_time) <= nowSec)) res.water.push(id);
        // 杂草
        if ((plant.weed_owners || []).length > 0 || (n(cur.weeds_time) > 0 && n(cur.weeds_time) <= nowSec)) res.weed.push(id);
        // 虫害
        if ((plant.insect_owners || []).length > 0 || (n(cur.insect_time) > 0 && n(cur.insect_time) <= nowSec)) res.insect.push(id);
        // 施肥
        const used = fertsOf(plant);
        if (!used[FERT_NORMAL] && phase >= PHASE.SEED && phase < PHASE.MATURE) res.fertilizerNormal.push(id);
        if (!used[FERT_ORGANIC] && phase >= PHASE.SEED && phase < PHASE.MATURE) res.fertilizerOrganic.push(id);
        res.growing.push(id);
        res.detail.push({ id, pname, phase: PHASE_CN[phase] || String(phase) });
    }
    return res;
}

async function harvestLands(client, ids, hostGid) {
    if (!ids.length) return 0;
    let ok = 0;
    for (const part of chunk(ids, 15)) {
        try {
            await api(client, SVC.plant, 'Harvest', 'HarvestReq',
                { land_ids: part, host_gid: hostGid || 0, is_all: 0 }, 'LandReply');
            ok += part.length;
        } catch (e) {
            logDbg('收获失败: ' + e.message, client.tag());
            // 逐块重试，避免整批因单块状态变化而失败
            for (const id of part) {
                try {
                    await api(client, SVC.plant, 'Harvest', 'HarvestReq',
                        { land_ids: [id], host_gid: hostGid || 0, is_all: 0 }, 'LandReply');
                    ok += 1;
                } catch (_) { /* ignore */ }
                await gap(0.4);
            }
        }
        await gap(0.6);
    }
    return ok;
}

async function landOp(client, method, ids, hostGid) {
    if (!ids.length) return 0;
    let ok = 0;
    for (const part of chunk(ids, 15)) {
        try {
            await api(client, SVC.plant, method, 'LandIdsReq', { land_ids: part, host_gid: hostGid || 0 }, 'LandReply');
            ok += part.length;
        } catch (e) {
            logDbg(`${method} 失败: ${e.message}`, client.tag());
        }
        await gap(0.5);
    }
    return ok;
}

async function removePlants(client, ids) {
    if (!ids.length) return 0;
    let ok = 0;
    for (const part of chunk(ids, 15)) {
        try {
            await api(client, SVC.plant, 'RemovePlant', 'RemovePlantReq', { land_ids: part }, 'LandReply');
            ok += part.length;
        } catch (e) { logDbg('铲除失败: ' + e.message, client.tag()); }
        await gap(0.5);
    }
    return ok;
}

async function plantOne(client, seedId, landId) {
    // 与官方客户端一致：只带 seed_id + land_ids
    await api(client, SVC.plant, 'Plant', 'PlantReq',
        { items: [{ seed_id: seedId, land_ids: [landId] }] }, 'LandReply');
}

async function fertilizeLands(client, ids, fertId) {
    if (!ids.length) return 0;
    if (client.noFertilizer) return 0;
    let ok = 0;
    for (const part of chunk(ids, 10)) {
        try {
            await api(client, SVC.plant, 'Fertilize', 'FertilizeReq',
                { land_ids: part, fertilizer_id: fertId }, 'FertilizeReply');
            ok += part.length;
        } catch (e) {
            const msg = String((e && e.message) || '');
            if (/1000019/.test(msg)) {
                client.noFertilizer = true;
                log('化肥不足，本次跳过施肥', client.tag());
                break;
            }
            logDbg('施肥失败: ' + msg, client.tag());
        }
        await gap(0.5);
    }
    return ok;
}

// ---------- 背包 ----------
async function getBagItems(client) {
    const r = await api(client, SVC.item, 'Bag', 'Empty', {}, 'BagReply');
    return (r.item_bag && r.item_bag.items) || [];
}

async function getBagMap(client) {
    const items = await getBagItems(client);
    const map = new Map();
    for (const it of items) {
        const id = n(it.id);
        if (!id) continue;
        map.set(id, (map.get(id) || 0) + n(it.count));
    }
    return map;
}

async function sellFruits(client) {
    let bag;
    try { bag = await getBagItems(client); }
    catch (e) { logWarn('读取出售背包失败: ' + e.message, client.tag()); return 0; }
    const sellIds = [];
    const seen = new Set();
    for (const item of bag) {
        const id = n(item.id), count = n(item.count), uid = n(item.uid);
        if (!FRUIT_SET.has(id) || count <= 0) continue;
        if (!Number.isSafeInteger(uid) || uid <= 0) {
            logWarn(`果实 #${id} 缺少有效 uid，跳过出售`, client.tag());
            continue;
        }
        if (seen.has(uid)) continue;
        seen.add(uid);
        sellIds.push({ id, count, uid });
    }
    if (!sellIds.length) return 0;
    let sold = 0;
    for (const part of chunk(sellIds, 15)) {
        try {
            const r = await api(client, SVC.item, 'Sell', 'SellReq', { items: part }, 'SellReply');
            const requested = new Map(part.map(item => [item.uid, item]));
            const confirmed = new Map();
            for (const item of (r.sell_items || [])) {
                const request = requested.get(n(item.uid));
                const count = n(item.count);
                if (request && n(item.id) === request.id && count > 0 && count <= request.count) {
                    confirmed.set(request.uid, { id: request.id, uid: request.uid, count });
                }
            }
            const gold = (r.get_items || []).filter(item => n(item.id) === 1001)
                .reduce((total, item) => total + Math.max(0, n(item.count)), 0);
            if (gold > 0) client.stats.sellGold += gold;
            sold += confirmed.size;
            if (confirmed.size) log(`出售果实 ${[...confirmed.values()].map(p => plantNameByFruit(p.id) + 'x' + p.count).join('、')}，金币+${gold}`, client.tag());
            if (confirmed.size !== part.length) logWarn(`出售仅确认 ${confirmed.size}/${part.length} 堆果实，下轮重新读取背包`, client.tag());
        } catch (e) { logWarn('出售失败: ' + e.message, client.tag()); }
        await gap(0.6);
    }
    client.stats.sell += sold;
    return sold;
}

// ---------- 种子商店 ----------
async function getSeedShop(client) {
    const r = await api(client, SVC.shop, 'ShopInfo', 'ShopInfoReq', { shop_id: CFG.shopSeedId }, 'ShopInfoReply');
    return r.goods_list || [];
}

async function buySeed(client, needCount) {
    let goods;
    try { goods = await getSeedShop(client); } catch (e) { logDbg('读取种子商店失败: ' + e.message, client.tag()); return 0; }
    const usable = [];
    for (const g of goods) {
        if (!g.unlocked) continue;
        const rec = PLANT_BY_SEED.get(n(g.item_id));
        if (!rec || rec.size > 1) continue;
        let needLevel = 0;
        for (const c of (g.conds || [])) if (n(c.type) === 1) needLevel = n(c.param);
        if (needLevel > client.user.level) continue;
        if (n(g.limit_count) > 0 && n(g.bought_num) >= n(g.limit_count)) continue;
        usable.push({ goods: g, rec, price: n(g.price), level: needLevel });
    }
    if (!usable.length) { logWarn('种子商店没有可买种子', client.tag()); return 0; }
    // 选等级最高（经验最高）的便宜种子
    usable.sort((a, b) => (b.level - a.level) || (b.rec.exp - a.rec.exp));
    let bought = 0;
    for (const u of usable) {
        if (bought >= needCount) break;
        const price = Math.max(1, u.price);
        const afford = Math.floor(client.user.gold / price);
        if (afford <= 0) continue;
        const num = Math.min(needCount - bought, afford, 20);
        if (num <= 0) continue;
        try {
            await api(client, SVC.shop, 'BuyGoods', 'BuyGoodsReq',
                { goods_id: n(u.goods.id), num, price: u.price }, 'BuyGoodsReply');
            bought += num;
            client.user.gold -= price * num;
            log(`购买种子 ${u.rec.name} x${num}（单价${price}）`, client.tag());
        } catch (e) {
            logDbg(`购买 ${u.rec.name} 失败: ${e.message}`, client.tag());
        }
        await gap(0.8);
    }
    return bought;
}

// ---------- 种植主流程 ----------
function pickSeedsFromBag(bag) {
    const list = [];
    for (const [id, count] of bag) {
        // Explicitly approved bag seed, missing from the bundled crop table.
        const rec = PLANT_BY_SEED.get(id) || (id === 20307
            ? { seedId: id, name: `种子#${id}`, level: 0, exp: 0, size: 1, bagOnly: true }
            : null);
        if (!rec || count <= 0) continue;
        if (rec.size > 1) continue;                 // 2x2 等大体积种子需要多块地，跳过
        list.push({ seedId: id, count, rec });
    }
    if (CFG.strategy === 'preferred' && CFG.preferredSeed > 0) {
        list.sort((a, b) => (b.seedId === CFG.preferredSeed) - (a.seedId === CFG.preferredSeed) || b.rec.level - a.rec.level);
    } else if (CFG.strategy === 'exp') {
        list.sort((a, b) => b.rec.exp - a.rec.exp);
    } else {
        list.sort((a, b) => b.rec.level - a.rec.level || b.rec.exp - a.rec.exp);
    }
    list.sort((a, b) => Number(!!b.rec.bagOnly) - Number(!!a.rec.bagOnly));
    return list;
}

async function plantLands(client, landIds) {
    if (!landIds.length) return { count: 0, ids: [] };
    let bag = await getBagMap(client);
    let seeds = pickSeedsFromBag(bag);
    if (!seeds.length) {
        log('背包里没有可用种子', client.tag());
        if (!CFG.autoBuySeed) return { count: 0, ids: [] };
        const bought = await buySeed(client, Math.min(landIds.length, 20));
        if (!bought) return { count: 0, ids: [] };
        bag = await getBagMap(client);
        seeds = pickSeedsFromBag(bag);
        if (!seeds.length) return { count: 0, ids: [] };
    }
    let planted = 0;
    const plantedIds = [];
    const rejectedSeeds = new Set();
    for (const landId of landIds) {
        // 找到还有库存的种子
        let pick = null;
        for (const s of seeds) {
            const left = n(bag.get(s.seedId));
            if (left > 0 && !rejectedSeeds.has(s.seedId)) { pick = s; break; }
        }
        if (!pick) {
            if (CFG.autoBuySeed && !rejectedSeeds.size) {
                const bought = await buySeed(client, landIds.length - planted);
                if (bought > 0) {
                    bag = await getBagMap(client);
                    seeds = pickSeedsFromBag(bag);
                    for (const s of seeds) { if (n(bag.get(s.seedId)) > 0 && !rejectedSeeds.has(s.seedId)) { pick = s; break; } }
                }
            }
            if (!pick) break;
        }
        try {
            await plantOne(client, pick.seedId, landId);
            bag.set(pick.seedId, n(bag.get(pick.seedId)) - 1);
            planted += 1;
            plantedIds.push(landId);
            log(`播种 ${pick.rec.name} → 土地#${landId}`, client.tag());
        } catch (e) {
            rejectedSeeds.add(pick.seedId);
            logWarn(`土地#${landId} 播种 ${pick.rec.name} 失败，本轮跳过该种子: ${e.message}`, client.tag());
        }
        await gap(0.5);
    }
    client.stats.plant += planted;
    return { count: planted, ids: plantedIds };
}

async function doFertilizer(client, analysis, plantedLands) {
    if (CFG.fertilizer === 'none') return;
    const wantNormal = CFG.fertilizer === 'normal' || CFG.fertilizer === 'both';
    const wantOrganic = CFG.fertilizer === 'organic' || CFG.fertilizer === 'both';
    let normalIds = (analysis.fertilizerNormal || []).slice(0, CFG.fertLimit);
    let organicIds = (analysis.fertilizerOrganic || []).slice(0, Math.max(0, CFG.organicLimit));
    if (plantedLands && plantedLands.length) {
        // 刚种下的地块直接施肥（不会重复，因为服务端会记录已用肥料）
        normalIds = normalIds.concat(plantedLands.slice(0, Math.max(0, CFG.fertLimit - normalIds.length)));
        organicIds = organicIds.concat(plantedLands.slice(0, Math.max(0, CFG.organicLimit - organicIds.length)));
    }
    normalIds = [...new Set(normalIds)];
    organicIds = [...new Set(organicIds)];
    if (wantNormal && normalIds.length) {
        const ok = await fertilizeLands(client, normalIds, FERT_NORMAL);
        if (ok) { client.stats.fertile += ok; log(`普通化肥 x${ok}`, client.tag()); }
    }
    if (wantOrganic && organicIds.length) {
        const ok = await fertilizeLands(client, organicIds, FERT_ORGANIC);
        if (ok) { client.stats.fertile += ok; log(`有机化肥 x${ok}`, client.tag()); }
    }
}

// ---------- 任务 / 活跃 ----------
async function doTasks(client) {
    const r = await api(client, SVC.task, 'TaskInfo', 'Empty', {}, 'TaskInfoReply');
    const ti = r.task_info || {};
    const all = [...(ti.daily_tasks || []), ...(ti.growth_tasks || []), ...(ti.tasks || [])];
    const claimable = [];
    for (const t of all) {
        const total = n(t.total_progress);
        if (!t.is_unlocked || t.is_claimed) continue;
        if (total > 0 && n(t.progress) >= total) claimable.push(n(t.id));
    }
    let claimed = 0;
    if (claimable.length) {
        try {
            const rep = await api(client, SVC.task, 'BatchClaimTaskReward', 'BatchClaimTaskReq',
                { ids: claimable, do_shared: 0 }, 'ClaimTaskReply');
            claimed = claimable.length;
            log(`领取任务奖励 ${claimed} 个${rewardSummary(rep)}`, client.tag());
        } catch (e) {
            logDbg('批量领任务失败，逐条重试: ' + e.message, client.tag());
            for (const id of claimable) {
                try {
                    const rep = await api(client, SVC.task, 'ClaimTaskReward', 'ClaimTaskReq',
                        { id, do_shared: 0 }, 'ClaimTaskReply');
                    claimed += 1;
                    log(`领取任务#${id}${rewardSummary(rep)}`, client.tag());
                } catch (_) { /* ignore */ }
                await gap(0.4);
            }
        }
    }
    // 活跃度宝箱
    let activeClaimed = 0;
    for (const act of (ti.actives || [])) {
        const type = n(act.type);
        const points = (act.rewards || []).filter(x => n(x.status) === 2).map(x => n(x.point_id)).filter(x => x > 0);
        if (!points.length) continue;
        try {
            const rep = await api(client, SVC.task, 'ClaimDailyReward', 'ClaimDailyRewardReq',
                { type, point_ids: points }, 'ClaimTaskReply');
            activeClaimed += points.length;
            log(`领取${type === 1 ? '日' : '周'}活跃宝箱 x${points.length}${rewardSummary(rep)}`, client.tag());
        } catch (e) { logDbg('活跃宝箱领取失败: ' + e.message, client.tag()); }
        await gap(0.6);
    }
    client.stats.task += claimed + activeClaimed;
    return claimed + activeClaimed;
}

function rewardSummary(rep) {
    const items = (rep && (rep.items || rep.get_items)) || [];
    if (!items.length) return '';
    return '，获得：' + items.map(i => `${i.id === 1001 ? '金币' : (i.id === 1002 ? '点券' : '物品')}x${n(i.count)}`).join('、');
}

// ---------- 邮箱 ----------
async function doEmails(client) {
    let total = 0;
    for (const boxType of [1, 2]) {
        let list;
        try {
            const r = await api(client, SVC.email, 'GetEmailList', 'EmailListReq', { box_type: boxType }, 'EmailListReply');
            list = r.emails || [];
        } catch (e) { logDbg(`读取邮箱${boxType}失败: ${e.message}`, client.tag()); continue; }
        const claimable = list.filter(m => m.has_reward && !m.claimed);
        if (!claimable.length) continue;
        try {
            const rep = await api(client, SVC.email, 'BatchClaimEmail', 'ClaimEmailReq',
                { box_type: boxType, email_id: '' }, 'ClaimEmailReply');
            total += claimable.length;
            log(`一键领取邮件 ${claimable.length} 封（邮箱${boxType}）${rewardSummary(rep)}`, client.tag());
        } catch (e) {
            logDbg('邮件批量领取失败，逐封领取: ' + e.message, client.tag());
            for (const m of claimable) {
                try {
                    const rep = await api(client, SVC.email, 'ClaimEmail', 'ClaimEmailReq',
                        { box_type: boxType, email_id: String(m.id || '') }, 'ClaimEmailReply');
                    total += 1;
                    log(`领取邮件「${m.title || ''}」${rewardSummary(rep)}`, client.tag());
                } catch (_) { /* ignore */ }
                await gap(0.4);
            }
        }
        await gap(0.5);
    }
    client.stats.email += total;
    return total;
}

// ---------- 分享 / 会员 / 月卡 / 红包 / 免费礼包 / 图鉴 ----------
async function doShare(client) {
    try {
        const chk = await api(client, SVC.share, 'CheckCanShare', 'Empty', {}, 'CheckCanShareReply');
        if (!chk.can_share) return 0;
        await api(client, SVC.share, 'ReportShare', 'ReportShareReq', { shared: 1 }, 'ReportShareReply');
        await gap(0.5);
        const rep = await api(client, SVC.share, 'ClaimShareReward', 'ClaimShareRewardReq', { claimed: 1 }, 'ClaimShareRewardReply');
        if (rep && rep.has_reward) {
            client.stats.share += 1;
            log('领取分享奖励' + rewardSummary({ items: rep.items }), client.tag());
            return 1;
        }
    } catch (e) { logDbg('分享奖励失败: ' + e.message, client.tag()); }
    return 0;
}

async function doVipGift(client) {
    try {
        const st = await api(client, SVC.vip, 'GetDailyGiftStatus', 'Empty', {}, 'DailyGiftStatusReply');
        if (!st.can_claim) return 0;
        const rep = await api(client, SVC.vip, 'ClaimDailyGift', 'Empty', {}, 'ClaimDailyGiftReply');
        client.stats.vip += 1;
        log('领取QQ会员每日礼包' + rewardSummary(rep), client.tag());
        return 1;
    } catch (e) { logDbg('会员礼包失败: ' + e.message, client.tag()); return 0; }
}

async function doMonthCard(client) {
    try {
        const r = await api(client, SVC.mall, 'GetMonthCardInfos', 'Empty', {}, 'MonthCardListReply');
        const list = (r.infos || []).filter(i => i.can_claim);
        let cnt = 0;
        for (const i of list) {
            try {
                const rep = await api(client, SVC.mall, 'ClaimMonthCardReward', 'ClaimMonthCardReq',
                    { goods_id: n(i.goods_id) }, 'ClaimMonthCardReply');
                cnt += 1;
                log('领取月卡奖励' + rewardSummary(rep), client.tag());
            } catch (e) { logDbg('月卡领取失败: ' + e.message, client.tag()); }
            await gap(0.6);
        }
        client.stats.monthcard += cnt;
        return cnt;
    } catch (e) { logDbg('月卡查询失败: ' + e.message, client.tag()); return 0; }
}

async function doRedPacket(client) {
    try {
        const r = await api(client, SVC.redpacket, 'GetTodayClaimStatus', 'Empty', {}, 'RedPacketStatusReply');
        const list = (r.infos || []).filter(i => i.can_claim);
        let cnt = 0;
        for (const i of list) {
            try {
                await api(client, SVC.redpacket, 'ClaimRedPacket', 'ClaimRedPacketReq', { id: n(i.id) }, 'ClaimRedPacketReply');
                cnt += 1;
            } catch (e) { logDbg('红包领取失败: ' + e.message, client.tag()); }
            await gap(0.5);
        }
        if (cnt) log(`领取开服红包 x${cnt}`, client.tag());
        client.stats.redpacket += cnt;
        return cnt;
    } catch (e) { logDbg('红包查询失败: ' + e.message, client.tag()); return 0; }
}

function parseMallPrice(bytes) {
    const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    let pos = 0, price = 0;
    while (pos < b.length) {
        let key; [key, pos] = pbReadVarint(b, pos);
        const field = key >>> 3, wire = key & 7;
        if (wire !== 0) break;
        let val; [val, pos] = pbReadVarint(b, pos);
        if (field === 2) price = val;
    }
    return price;
}

async function doFreeGifts(client) {
    try {
        const r = await api(client, SVC.mall, 'GetMallListBySlotType', 'MallListReq', { slot_type: 1 }, 'MallListReply');
        const raw = r.goods_list || [];
        let cnt = 0;
        for (const buf of raw) {
            let g;
            try { g = pbDecode('MallGoods', buf); } catch (_) { continue; }
            if (!g || !g.is_free || !n(g.goods_id)) continue;
            const goodsId = n(g.goods_id);
            // 需要看广告的礼包（名字带"广告"）脚本拿不到广告凭证，直接跳过
            if (/广告/.test(String(g.name || ''))) { logDbg(`免费礼包 #${goodsId} 需要看广告，跳过`, client.tag()); continue; }
            // 不同版本的 Purchase 参数形态不一样，逐个试（失败的形态只记调试日志）
            const variants = [
                { goods_id: goodsId, count: 1 },
                { goods_id: goodsId, count: 0 },
                { goods_id: goodsId, count: 1, slot_type: 1 },
                { goods_id: goodsId, count: 1, slot_type: 0 },
            ];
            let done = false;
            for (const v of variants) {
                try {
                    await api(client, SVC.mall, 'Purchase', 'PurchaseReq', v, 'PurchaseReply');
                    cnt += 1;
                    done = true;
                    log(`领取商城免费礼包 #${goodsId} ${g.name || ''}`, client.tag());
                    break;
                } catch (e) {
                    const msg = String((e && e.message) || '');
                    if (/1031003|限购/.test(msg)) { logDbg(`免费礼包 #${goodsId} 今日已领完`, client.tag()); done = true; break; }
                    if (/1000020/.test(msg)) { logDbg(`免费礼包 #${goodsId} 参数不被接受（可能需要广告/活动入口），跳过`, client.tag()); done = true; break; }
                    logDbg(`免费礼包 #${goodsId} 形态 ${JSON.stringify(v)} → ${msg}`, client.tag());
                }
                await gap(0.4);
            }
            if (!done) logDbg(`免费礼包 #${goodsId} 未能领取`, client.tag());
        }
        if (cnt) log(`免费礼包共领取 ${cnt} 个`, client.tag());
        client.stats.gift += cnt;
        return cnt;
    } catch (e) { logDbg('商城查询失败: ' + e.message, client.tag()); return 0; }
}

async function doIllustrated(client) {
    try {
        const rep = await api(client, SVC.illustrated, 'ClaimAllRewardsV2', 'ClaimIllustratedReq',
            { only_claimable: 1 }, 'ClaimIllustratedReply');
        const items = [...(rep.items || []), ...(rep.bonus_items || [])];
        if (items.length) {
            client.stats.illustrated += 1;
            log('领取图鉴奖励' + rewardSummary({ items }), client.tag());
            return 1;
        }
    } catch (e) {
        const msg = String((e && e.message) || '');
        if (/1013002|未解锁/.test(msg)) logDbg('图鉴未解锁，跳过', client.tag());
        else logDbg('图鉴奖励失败: ' + msg, client.tag());
    }
    return 0;
}


// ============================================================================
// 九、好友农场（偷菜 / 帮忙 / 放虫放草）
// ============================================================================
function analyzeFriendLands(client, lands) {
    const nowSec = client.serverNowSec();
    const res = { steal: [], stealInfo: [], water: [], weed: [], insect: [], growing: [] };
    for (const land of lands) {
        const id = n(land.id);
        if (!land.unlocked || n(land.master_land_id) > 0) continue;
        const plant = land.plant;
        if (!plant || !plant.id || !((plant.phases || []).length)) continue;
        const cur = pickPhase(plant, nowSec);
        if (!cur) continue;
        const phase = n(cur.phase);
        if (phase === PHASE.DEAD) continue;
        if (phase === PHASE.MATURE) {
            if (plant.stealable && n(plant.left_fruit_num) !== 0) {
                res.steal.push(id);
                res.stealInfo.push(plantNameBySeed(n(plant.id)));
            }
        } else {
            if (n(plant.dry_num) > 0 || (n(cur.dry_time) > 0 && n(cur.dry_time) <= nowSec)) res.water.push(id);
            if ((plant.weed_owners || []).length > 0 || (n(cur.weeds_time) > 0 && n(cur.weeds_time) <= nowSec)) res.weed.push(id);
            if ((plant.insect_owners || []).length > 0 || (n(cur.insect_time) > 0 && n(cur.insect_time) <= nowSec)) res.insect.push(id);
            res.growing.push(id);
        }
    }
    return res;
}

// Private runtime state is kept outside the source files.
function stateDir() {
    const dir = path.resolve(CFG.stateDir || path.join(__dirname, 'state'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}

// 好友游标（多账号各自独立，落盘到状态目录，实现分批轮询）
function stateFile(client) {
    return path.join(stateDir(), `friend-cursor-${client.user.gid || 'x'}.json`);
}

// Private fallback identity received from the gateway.
function openidFile() { return path.join(stateDir(), 'openid.json'); }
function deadCodeFile() { return path.join(stateDir(), 'dead-codes.json'); }

// 记录失效 code，避免定时任务反复用它去撞网关
// v1.17.0.7：加「冷却解禁」——网关的 400(missing openid) 有时只是上一会话还没释放，
// 之前一次失败就把 code 永久拉黑，导致到点退出后再也起不来。现在默认 20 分钟后自动解禁。
function deadCodeKey(code) { return String(code || '').trim(); }
function markDeadCode(code, reason) {
    try {
        const f = deadCodeFile();
        let list = [];
        try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { list = []; }
        if (!Array.isArray(list)) list = [];
        const key = deadCodeKey(code);
        const prev = list.find(x => x && deadCodeKey(x.code) === key) || {};
        list = list.filter(x => !(x && deadCodeKey(x.code) === key));
        list.push({
            code: key,
            reason: String(reason || '').slice(0, 120),
            fails: (Number(prev.fails) || 0) + 1,
            at: new Date().toISOString(),
        });
        if (list.length > 50) list = list.slice(-50);
        fs.writeFileSync(f, JSON.stringify(list, null, 1));
    } catch (_) { /* ignore */ }
}
function isDeadCode(code) {
    try {
        const f = deadCodeFile();
        const list = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!Array.isArray(list)) return null;
        const key = deadCodeKey(code);
        const rec = list.find(x => x && deadCodeKey(x.code) === key);
        if (!rec) return null;
        const ttlMin = CFG.deadTtl;                       // 0 = 永久拉黑
        const at = Date.parse(rec.at || '') || 0;
        if (ttlMin > 0 && at && Date.now() - at > ttlMin * 60000) {
            try {
                const rest = list.filter(x => !(x && deadCodeKey(x.code) === key));
                fs.writeFileSync(f, JSON.stringify(rest, null, 1));
            } catch (_) { /* ignore */ }
            log(`凭据的失效冷却已到期（${ttlMin} 分钟），本次重新尝试登录`);
            return null;
        }
        return rec;
    } catch (_) { return null; }
}
function loadSavedOpenid() {
    try {
        const f = openidFile();
        if (!fs.existsSync(f)) return '';
        const j = JSON.parse(fs.readFileSync(f, 'utf8'));
        return String(j.openid || '');
    } catch (_) { return ''; }
}
function saveSavedOpenid(oid, extra) {
    try {
        fs.writeFileSync(openidFile(), JSON.stringify(Object.assign({ openid: oid, savedAt: Date.now() }, extra || {}), null, 2));
        return true;
    } catch (_) { return false; }
}
function loadFriendCursor(client) {
    try {
        const f = stateFile(client);
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')) || {};
    } catch (_) { /* ignore */ }
    return {};
}
function saveFriendCursor(client, obj) {
    try { fs.writeFileSync(stateFile(client), JSON.stringify(obj)); } catch (_) { /* ignore */ }
}

// No built-in account or friend identifiers.
function friendGidsFile() { return path.join(stateDir(), 'friend-gids.json'); }
function loadFriendGids(client) {
    const envList = String(process.env.QQFARM_FRIEND_GIDS || '').split(/[,\s]+/).map(x => n(x)).filter(x => x > 0);
    const clean = ids => [...new Set(ids.map(x => n(x)).filter(x => Number.isSafeInteger(x) && x > 0 && x !== n(client.user.gid)))];
    if (envList.length) return clean(envList);
    const accountFile = path.join(stateDir(), `friend-gids-${client.user.gid}.json`);
    for (const file of [accountFile, friendGidsFile()]) {
        try {
            const j = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Array.isArray(j)) return clean(j);
        } catch (_) { /* try legacy list */ }
    }
    return [];
}

async function queryFriendStatuses(client, gids) {
    const found = new Map();
    for (const batch of chunk(gids, 50)) {
        if (client.closedByUser) break;
        const requested = new Set(batch);
        try {
            const rep = await api(client, SVC.friend, 'GetGameFriends', 'GameFriendsReq',
                { gids: batch, flag: 1 }, 'FriendsReply');
            for (const friend of (rep.game_friends || [])) {
                const gid = n(friend.gid);
                if (requested.has(gid)) found.set(gid, friend);
            }
        } catch (e) {
            logWarn(`好友状态查询失败（本批 ${batch.length} 人）：${e.message}`, client.tag());
        }
        await gap(0.8);
    }
    return gids.filter(gid => found.has(gid)).map(gid => found.get(gid));
}

function selectStealableFriends(gids, friends, nowSec, cursor, limit) {
    if (!gids.length) return { eligible: [], picked: [], nextCursor: 0 };
    const states = new Map(friends.map(friend => [n(friend.gid), friend]));
    const start = Math.max(0, n(cursor)) % gids.length;
    const eligible = [];
    const indices = [];
    for (let i = 0; i < gids.length; i++) {
        const index = (start + i) % gids.length;
        const friend = states.get(gids[index]);
        const plant = friend && friend.plant;
        if (!plant) continue;
        const ripeTime = n(plant.ripe_time_sec);
        if (n(plant.steal_plant_num) > 0 || (ripeTime > 0 && ripeTime <= nowSec)) {
            eligible.push(friend);
            indices.push(index);
        }
    }
    const count = Math.max(0, Math.trunc(n(limit)));
    const picked = eligible.slice(0, count);
    const nextCursor = picked.length ? (indices[picked.length - 1] + 1) % gids.length : start;
    return { eligible, picked, nextCursor };
}

async function doFriends(client) {
    if (!CFG.autoFriend) return 0;
    if (!client.sessionToken) { logWarn('缺少会话 token，跳过好友巡查', client.tag()); return 0; }
    const gids = loadFriendGids(client);
    if (!gids.length) { log('没有可用好友 gid（可用 QQFARM_FRIEND_GIDS 指定）', client.tag()); return 0; }
    const friends = await queryFriendStatuses(client, gids);
    const cur = loadFriendCursor(client);
    const { eligible, picked, nextCursor } = selectStealableFriends(gids, friends, client.serverNowSec(), cur.idx, CFG.friendMax);
    cur.idx = nextCursor;
    cur.updatedAt = Date.now();
    saveFriendCursor(client, cur);

    log(`好友状态：已查询 ${friends.length}/${gids.length} 人 | 可偷候选 ${eligible.length} 人 | 本轮访问 ${picked.length} 人（仅偷菜）`, client.tag());
    let acted = 0;
    for (const friend of picked) {
        if (client.closedByUser) break;
        const gid = n(friend.gid);
        try {
            acted += await visitFriend(client, gid, friend.remark || friend.name || String(gid));
            client.stats.friends += 1;
        } catch (e) {
            logDbg(`访问好友 ${gid} 失败: ${e.message}`, client.tag());
        }
        await gap(1.2);
    }
    if (acted > 0 && CFG.autoSell && !client.closedByUser) await sellFruits(client);
    return acted;
}

async function visitFriend(client, gid, name) {
    // Enter 必须带会话 token（抓包实测字段：1=host_gid, 2=reason, 3=0, 7=token）
    logDbg(`→ 进入 ${name}(${gid}) 农场`, client.tag());
    let entered;
    try {
        entered = await api(client, SVC.visit, 'Enter', 'EnterReq2',
            { host_gid: gid, reason: 2, flag: 0, token: client.sessionToken }, 'EnterReply');
        logDbg(`  Enter 成功`, client.tag());
    } catch (e) {
        logWarn(`进入 ${name} 农场失败: ${e.message}`, client.tag());
        return 0;
    }

    // AllLands returns our own farm even with host_gid; Enter carries the friend's lands.
    const lands = entered.lands || [];
    if (n(entered.basic && entered.basic.gid) !== gid || !lands.length) {
        logWarn(`进入 ${name} 后未获得匹配的好友土地，跳过偷菜`, client.tag());
        try { await api(client, SVC.visit, 'Leave', 'LeaveReq2', { host_gid: gid, flag: 0 }, 'Empty'); } catch (_) { }
        return 0;
    }

    const a = analyzeFriendLands(client, lands);
    log(`好友 ${name}：读取 ${lands.length} 块地 | 可偷 ${a.steal.length} 块`, client.tag());
    let acted = 0;

    if (a.steal.length) {
        let cap = a.steal.length;
        try {
            const chk = await api(client, SVC.plant, 'CheckCanOperate', 'CheckCanOperateReq',
                { host_gid: gid, operation_id: 10008 }, 'CheckCanOperateReply');
            if (!n(chk.can_operate)) cap = 0;
            else cap = Math.min(cap, Math.max(0, n(chk.can_steal_num)));
            if (cap <= 0) log(`好友 ${name}：网关返回无可用偷取额度，跳过`, client.tag());
        } catch (e) { logDbg(`偷取额度查询失败，按土地标记尝试：${e.message}`, client.tag()); }
        const ok = cap > 0 ? await harvestLands(client, a.steal.slice(0, cap), gid) : 0;
        if (ok) {
            client.stats.steal += ok;
            log(`偷菜 ${name}: ${a.stealInfo.slice(0, 6).join('、')}${a.stealInfo.length > 6 ? '…' : ''} x${ok}`, client.tag());
            acted += ok;
        }
    }
    try { await api(client, SVC.visit, 'Leave', 'LeaveReq2', { host_gid: gid, flag: 0 }, 'Empty'); } catch (_) { /* ignore */ }
    return acted;
}

// ============================================================================
// 十、单账号主循环
// ============================================================================
async function runRanchCycle(client) {
    if (CFG.ranch === false || client.closedByUser || !client.loggedIn) return;
    if (client.lastRanchAt && Date.now() - client.lastRanchAt < Math.max(15000, (Number(CFG.ranchTick) || 90) * 1000)) return;
    client.lastRanchAt = Date.now();
    try {
        const file = process.env.QQFARM_RANCH_MODULE || path.join(__dirname, 'ranch.js');
        const ranch = require(file).createRanch({
            ...require(path.join(path.dirname(file), 'qqfarm.js')), log, gap, stateDir,
        });
        await ranch.cycle(client);
    } catch (e) { logWarn('牧场模块异常: ' + e.message, client.tag()); }
}

async function farmCycle(client) {
    await runRanchCycle(client);
    if (CFG.autoSell) await sellFruits(client);
    const lands = await getLands(client, 0);
    if (!lands.length) { logWarn('没有读到土地数据', client.tag()); return; }
    const a = analyzeLands(client, lands);
    const total = lands.filter(l => l.unlocked && n(l.master_land_id) === 0).length;
    log(`农场巡查：${total} 块地 | 可收 ${a.harvest.length} | 缺水 ${a.water.length} | ` +
        `草 ${a.weed.length} | 虫 ${a.insect.length} | 空地 ${a.empty.length} | 枯死 ${a.dead.length} | 生长 ${a.growing.length}`, client.tag());

    let harvested = 0;
    if (a.harvest.length) {
        harvested = await harvestLands(client, a.harvest, 0);
        if (harvested) { client.stats.harvest += harvested; logOk(`收获 ${harvested} 块地`, client.tag()); }
    }
    if (a.dead.length) {
        const r = await removePlants(client, a.dead);
        if (r) { client.stats.dead += r; log(`铲除枯死作物 ${r} 块`, client.tag()); }
    }
    if (a.water.length) { const r = await landOp(client, 'WaterLand', a.water, 0); if (r) { client.stats.water += r; log(`浇水 ${r} 块`, client.tag()); } }
    if (a.weed.length) { const r = await landOp(client, 'WeedOut', a.weed, 0); if (r) { client.stats.weed += r; log(`除草 ${r} 块`, client.tag()); } }
    if (a.insect.length) { const r = await landOp(client, 'Insecticide', a.insect, 0); if (r) { client.stats.insect += r; log(`除虫 ${r} 块`, client.tag()); } }

    const plantTargets = [...a.empty, ...a.dead];
    // 刚收获的土地（单季作物）立刻补种，多季作物要等下一季成熟
    const landMap = new Map(lands.map(l => [n(l.id), l]));
    for (const id of a.harvest) {
        const land = landMap.get(id);
        const seedId = n(land && land.plant && land.plant.id);
        const rec = PLANT_BY_SEED.get(seedId);
        if (!rec || rec.seasons <= 1) plantTargets.push(id);
    }
    let plantedIds = [];
    if (plantTargets.length) {
        const r = await plantLands(client, plantTargets);
        plantedIds = r.ids || [];
    }
    await doFertilizer(client, a, plantedIds);

    if (harvested > 0 && CFG.autoSell) await sellFruits(client);
}

async function dailyCycle(client) {
    log('开始处理每日任务 / 礼包', client.tag());
    const steps = [
        ['每日任务', CFG.autoTask, () => doTasks(client)],
        ['邮箱奖励', CFG.autoEmail, () => doEmails(client)],
        ['分享奖励', CFG.autoShare, () => doShare(client)],
        ['QQ会员礼包', CFG.autoVip, () => doVipGift(client)],
        ['月卡礼包', CFG.autoMonthCard, () => doMonthCard(client)],
        ['开服红包', CFG.autoRedPacket, () => doRedPacket(client)],
        ['商城免费礼包', CFG.autoGift, () => doFreeGifts(client)],
        ['图鉴奖励', CFG.autoIllustrated, () => doIllustrated(client)],
    ];
    for (const [name, enabled, fn] of steps) {
        if (!enabled) continue;
        try {
            await fn();
        } catch (e) {
            logWarn(`${name} 处理异常: ${e.message}`, client.tag());
        }
        await gap(0.6);
    }
}

function dateKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 等待断线重连完成
function abortStalledConnection(ws) {
    if (!ws) return;
    if (typeof ws.terminate === 'function') ws.terminate();
    else if (ws.socket && typeof ws.socket.destroy === 'function') ws.socket.destroy();
    else if (typeof ws.close === 'function') ws.close();
}

async function requireRecoveredConnection(client, timeoutMs = 90000) {
    if (client.loggedIn) return;
    const recovered = await waitLogin(client, timeoutMs);
    if (!recovered) throw new Error('连接未能恢复，异常退出以触发后台服务重启');
    logOk('重连成功，继续挂机', client.tag());
}

function waitLogin(client, timeoutMs) {
    if (client.loggedIn) return Promise.resolve(true);
    return new Promise(resolve => {
        let timer = null;
        const done = (ok) => {
            if (timer) clearTimeout(timer);
            client.removeListener('login', onOk);
            resolve(ok);
        };
        const onOk = () => done(true);
        client.once('login', onOk);
        timer = setTimeout(() => done(false), timeoutMs);
    });
}

// 外层重试：网关 400(missing openid) 常常只是「上一会话还没释放」，不是 code 真失效。
// 连续重试 QQFARM_LOGIN_RETRY 次都失败，才把 code 标记为失效。
async function runAccount(code, idx, urlOverride, openid) {
    const maxTries = Math.max(1, CFG.loginRetry);
    const label = `账号${idx}`;
    let last = null;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
        last = await runAccountOnce(code, idx, urlOverride, openid);
        if (!last.loginRejected) break;
        if (attempt >= maxTries) break;
        const waitS = [20, 45, 90, 120][Math.min(attempt - 1, 3)];
        logWarn(`登录被拒（第 ${attempt}/${maxTries} 次）：${last.error}`, label);
        logWarn(`${waitS}s 后重试（网关 400/missing openid 多半是上一会话未释放，不等于 code 失效）`, label);
        await sleep(waitS * 1000);
    }
    if (last && last.loginRejected) {
        if (typeof markDeadCode === 'function') markDeadCode(code, last.error);
        last.codeDead = true;
        logWarn(`连续 ${maxTries} 次登录被拒，已标记该 code 失效（${CFG.deadTtl > 0 ? CFG.deadTtl + ' 分钟后会自动重试' : '永久跳过，设 QQFARM_FORCE=1 可强试'}）`, label);
    }
    return last;
}

async function runAccountOnce(code, idx, urlOverride, openid) {
    const client = new FarmClient(code, idx, urlOverride, openid);
    const label = `账号${idx}`;
    const t0 = Date.now();
    let uptimeMin = 0;
    let codeDead = false;
    let loginRejected = false;
    // 已知失效的 code 直接跳过，避免定时任务反复撞网关
    if (!CFG.force && typeof isDeadCode === 'function') {
        const dead = isDeadCode(code);
        if (dead) {
            logWarn(`凭据已标记失效（${dead.at}：${dead.reason}），本次跳过`, label);
            logWarn('换一个新 code（更新 QQFARM_CODE）后会自动恢复；想强制重试可设 QQFARM_FORCE=1', label);
            return {
                idx, name: label, gid: 0, level: 0, uptimeMin: 0,
                gold: 0, exp: 0, goldGain: 0, expGain: 0,
                stats: newStats(), error: 'code-dead', codeDead: true,
            };
        }
    }
    log('='.repeat(60));
    log(`开始运行 ${label}`, label);
    let fatal = null;
    try {
        const user = await client.connect();
        client.stats.gold0 = n(user.gold);
        client.stats.exp0 = n(user.exp);
        logOk(`就绪：${user.name} Lv${user.level} 金币 ${user.gold} 经验 ${user.exp}`, client.tag());

        // 首次完整一轮
        await farmCycle(client);
        await dailyCycle(client);
        if (CFG.autoFriend) { log('开始好友巡查', client.tag()); await doFriends(client); }

        if (CFG.mode === 'loop') {
            const unlimited = !(CFG.runMinutes > 0);
            const deadline = unlimited ? Infinity : Date.now() + CFG.runMinutes * 60000;
            const farmInterval = Math.max(5000, CFG.farmTick * 1000);
            const friendInterval = Math.max(5000, CFG.friendTick * 1000);
            let nextFarm = Date.now() + farmInterval;
            let nextFriend = Date.now() + friendInterval;
            let lastDate = dateKey();
            log(unlimited
                ? `进入挂机模式：不限时长，一直跑到掉线（农场 ${CFG.farmTick}s / 好友 ${CFG.friendTick}s）`
                : `进入挂机模式，剩余 ${CFG.runMinutes} 分钟（农场 ${CFG.farmTick}s / 好友 ${CFG.friendTick}s）`, client.tag());
            while (Date.now() < deadline && !client.closedByUser) {
                const due = Math.min(nextFarm, CFG.autoFriend ? nextFriend : Infinity, deadline);
                await sleep(Math.max(0, due - Date.now()));
                if (client.closedByUser) break;
                if (Date.now() >= deadline) break;
                if (!client.loggedIn) {
                    await requireRecoveredConnection(client);
                }
                try {
                    if (dateKey() !== lastDate) { lastDate = dateKey(); await dailyCycle(client); }
                    if (Date.now() >= nextFriend && CFG.autoFriend) {
                        nextFriend = Date.now() + friendInterval;
                        await doFriends(client);
                    }
                    if (Date.now() >= nextFarm && !client.closedByUser) {
                        nextFarm = Date.now() + farmInterval;
                        await farmCycle(client);
                    }
                } catch (e) {
                    logWarn('挂机循环异常: ' + e.message, client.tag());
                }
            }
            if (!unlimited && !client.closedByUser && Date.now() >= deadline) {
                log(`已到设定时长 ${CFG.runMinutes} 分钟，本轮正常结束（不是掉线）；守护脚本会立刻重新拉起`, client.tag());
            }
        }
    } catch (e) {
        const msg = String(e && e.message || e);
        if (/Unexpected server response:\s*400/.test(msg) || /code=400/.test(msg) ||
            /1020001/.test(msg) || /missing openid/i.test(msg)) {
            // 网关这句 "missing openid parameter" 实测就是「code 无效/已用过」，也可能是上一会话未释放
            logErr('网关拒绝登录：code 失效/已被使用，或上一会话还没释放（' + msg + '）', client.tag());
            logErr('若多次重试都失败：重新获取游戏登录连接，更新 QQFARM_URL 后重启进程。', client.tag());
            loginRejected = true;
        } else if (/Kickout:.*(版本|version)/i.test(msg)) {
            logErr('网关判定客户端版本过低/不合法：' + msg, client.tag());
            logErr('请把 QQFARM_VERSION 改成当前小游戏版本，例如 1.17.0.6_20261117。', client.tag());
        } else if (/Unexpected server response:\s*(401|403)/.test(msg)) {
            logErr('网关拒绝连接（' + msg + '）：账号被限制或 code 已失效。', client.tag());
            if (typeof markDeadCode === 'function') markDeadCode(code, msg);
            codeDead = true;
        } else {
            logErr('运行失败: ' + msg, client.tag());
        }
        fatal = new Error(msg);
    } finally {
        const s = client.stats;
        uptimeMin = Math.max(1, Math.round((Date.now() - t0) / 60000));
        const goldGain = n(client.user.gold) - s.gold0;
        const expGain = n(client.user.exp) - s.exp0;
        log('='.repeat(60));
        log(`本次会话时长：${uptimeMin} 分钟（${(uptimeMin / 60).toFixed(1)} 小时）`);
        log(`【${client.tag()}】收获${s.harvest} 种植${s.plant} 浇水${s.water} 除草${s.weed} 除虫${s.insect} ` +
            `偷菜${s.steal} 帮好友${s.help} 任务${s.task} 邮件${s.email} 礼包${s.gift} ` +
            `施肥${s.fertile} 出售${s.sell}件/金币${s.sellGold}`);
        log(`金币 ${s.gold0} → ${client.user.gold}（${goldGain >= 0 ? '+' : ''}${goldGain}）  ` +
            `经验 ${s.exp0} → ${client.user.exp}（${expGain >= 0 ? '+' : ''}${expGain}）`);
        client.close();
    }
    const s = client.stats;
    return {
        idx, name: client.user.name || label, gid: client.user.gid,
        level: client.user.level, uptimeMin,
        gold: client.user.gold, exp: client.user.exp,
        goldGain: n(client.user.gold) - s.gold0, expGain: n(client.user.exp) - s.exp0,
        stats: s, error: fatal ? fatal.message : '', codeDead, loginRejected,
    };
}

// ============================================================================
// 十二、通知
// ============================================================================
function buildReport(results) {
    const lines = [];
    for (const r of results) {
        if (r.error) {
            lines.push(`【${r.name}】运行失败：${r.error}`);
            continue;
        }
        const s = r.stats;
        lines.push(`【${r.name}】Lv${r.level} 金币${r.gold}(${r.goldGain >= 0 ? '+' : ''}${r.goldGain}) 经验${r.exp}(${r.expGain >= 0 ? '+' : ''}${r.expGain})`);
        lines.push(`  收获${s.harvest} 种植${s.plant} 浇水${s.water} 除草${s.weed} 除虫${s.insect} 偷菜${s.steal} 帮友${s.help}`);
        lines.push(`  任务${s.task} 邮件${s.email} 礼包${s.gift} 施肥${s.fertile} 出售${s.sell}件 金币+${s.sellGold}`);
    }
    return lines.join('\n');
}

// Bark 推送：QQFARM_BARK 填 key（如 aBcDeF123）或完整地址（https://api.day.app/aBcDeF123）
function pushBark(title, body, level) {
    if (!CFG.bark) return Promise.resolve(false);
    return new Promise(resolve => {
        let base = String(CFG.bark).trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(base)) base = `https://api.day.app/${encodeURIComponent(base)}`;
        const url = `${base}/${encodeURIComponent(title)}/${encodeURIComponent(String(body).slice(0, 800))}` +
            `?group=${encodeURIComponent(CFG.barkGroup || 'QQ农场')}` + (level ? `&level=${level}` : '');
        try {
            const u = new URL(url);
            const req = https.request({
                hostname: u.hostname, port: u.port || 443,
                path: u.pathname + u.search, method: 'GET',
                headers: { 'user-agent': 'qqfarm-bot' },
            }, res => { res.resume(); res.on('end', () => resolve(true)); });
            req.on('error', () => resolve(false));
            req.setTimeout(8000, () => { req.destroy(); resolve(false); });
            req.end();
        } catch (_) { resolve(false); }
    });
}

// 关键事件即时推送（掉线/被踢/重连失败），只在 QQFARM_NOTIFY=1 时发
function notifyDrop(title, body, level) {
    if (!CFG.notify) return;
    logWarn(`[推送] ${title}：${body}`);
    pushBark(title, body, level || 'timeSensitive');
    if (CFG.webhook) {
        try {
            const isWxWork = CFG.webhook.includes('qyapi.weixin.qq.com');
            const payload = isWxWork ? { msgtype: 'text', text: { content: `${title}\n${body}` } } : { title, content: body };
            const data = Buffer.from(JSON.stringify(payload));
            const u = new URL(CFG.webhook);
            const mod = u.protocol === 'http:' ? require('http') : https;
            const req = mod.request({
                hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': data.length },
            }, res => { res.resume(); });
            req.on('error', () => { });
            req.write(data); req.end();
        } catch (_) { /* ignore */ }
    }
}

async function notifyAll(results) {
    if (!CFG.notify) return;
    const content = buildReport(results);
    const title = 'QQ经典农场';
    const up = results.map(r => r.uptimeMin || 0).sort((a, b) => b - a)[0] || 0;
    await pushBark('QQ农场 · 会话结束', `${content}\n\n本次会话时长：${up} 分钟（${(up / 60).toFixed(1)} 小时）`);
    // 1) 青龙自带通知
    const cands = ['/ql/scripts/sendNotify.js', '/ql/data/scripts/sendNotify.js', './sendNotify.js'];
    for (const p of cands) {
        try {
            if (fs.existsSync(p)) {
                const mod = require(p);
                const fn = typeof mod === 'function' ? mod : (mod && mod.sendNotify);
                if (typeof fn === 'function') { await fn(title, content); logDbg('已通过青龙 sendNotify 推送'); return; }
            }
        } catch (e) { logDbg('sendNotify 调用失败: ' + e.message); }
    }
    // 2) 自定义 webhook（企业微信机器人 / 通用 JSON）
    if (CFG.webhook) {
        try {
            const isWxWork = CFG.webhook.includes('qyapi.weixin.qq.com');
            const payload = isWxWork
                ? { msgtype: 'text', text: { content: `${title}\n${content}` } }
                : { title, content };
            const data = Buffer.from(JSON.stringify(payload));
            const u = new URL(CFG.webhook);
            await new Promise((resolve, reject) => {
                const mod = u.protocol === 'http:' ? require('http') : https;
                const req = mod.request({
                    hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
                    path: u.pathname + u.search, method: 'POST',
                    headers: { 'content-type': 'application/json', 'content-length': data.length },
                }, res => { res.resume(); res.on('end', resolve); });
                req.on('error', reject);
                req.write(data); req.end();
            });
            logDbg('webhook 推送完成');
        } catch (e) { logWarn('webhook 推送失败: ' + e.message); }
    }
    // 3) pushplus
    if (CFG.pushplus) {
        try {
            const body = Buffer.from(JSON.stringify({ token: CFG.pushplus, title, content, template: 'txt' }));
            await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: 'www.pushplus.plus', path: '/send', method: 'POST',
                    headers: { 'content-type': 'application/json', 'content-length': body.length },
                }, res => { res.resume(); res.on('end', resolve); });
                req.on('error', reject); req.write(body); req.end();
            });
            logDbg('pushplus 推送完成');
        } catch (e) { logWarn('pushplus 推送失败: ' + e.message); }
    }
}

// ============================================================================
// Offline protocol and optional runtime crypto checks.
async function selftest(offline = false) {
    log('—— 自检开始 ——');
    let fail = 0;
    const ok = (name, cond, extra) => {
        if (cond) log(`${C.g}PASS${C.x} ${name}`);
        else { fail += 1; logWarn(`FAIL ${name} ${extra || ''}`); }
    };
    // protobuf
    const b1 = pbEncode('LoginReq', {
        session_id: 900000001,
        open_id: '0123456789ABCDEF0123456789ABCDEF',
        device_info: { client_version: CFG.version, sys_software: 'iOS 16.6', network: 'wifi', memory: 3647, device_id: 'iPhone 13<iPhone14,5>' },
        telecom_oper: 103,
        screen: '1007',
        report_data: { minigame_channel: 'other-qq' },
        sign: 'test-sign',
    });
    const d1 = pbDecode('LoginReq', b1);
    ok('LoginReq(PlayerLogin) 编解码', d1.device_info && d1.device_info.client_version === CFG.version && String(d1.open_id).length === 32 && d1.screen === '1007', JSON.stringify(d1).slice(0, 200));
    const g = pbEncode('Gate', { meta: { service_name: 'gamepb.userpb.UserService', method_name: 'Login', message_type: 1, client_seq: 7, server_seq: 3 }, body: Buffer.from([1, 2, 3]) });
    const dg = pbDecode('Gate', g);
    ok('Gate 编解码', dg.meta.client_seq === 7 && dg.meta.method_name === 'Login' && dg.body.length === 3);
    const pr = pbEncode('PlantReq', { items: [{ seed_id: 20002, land_ids: [11, 12], auto_slave: 1 }] });
    const dp = pbDecode('PlantReq', pr);
    ok('PlantReq 编解码', dp.items[0].seed_id === 20002 && dp.items[0].land_ids.length === 2);
    // 土地解析
    const landBuf = pbEncode('LandsReply', {
        lands: [{ id: 1, unlocked: 1, plant: { id: 20002, name: '白萝卜', dry_num: 1, phases: [{ phase: 3, begin_time: 100, dry_time: 0 }] } }],
    });
    const lands = pbDecode('LandsReply', landBuf).lands;
    const fakeClient = { serverNowSec: () => 200 };
    const an = analyzeLands(fakeClient, lands);
    ok('土地分析', an.water.length === 1 && an.growing.length === 1, JSON.stringify(an.detail));
    // Offline tests do not require a proprietary binary.
    if (offline) log('SKIP tsdk.wasm 加密（离线自检）');
    else try {
        await initCrypto();
        const plain = pbEncode('HeartbeatReq', { gid: 123456, client_version: CFG.version });
        const enc = encryptBody(plain);
        const dec = decryptBody(enc);
        ok('tsdk.wasm 加密', enc.length === plain.length && dec.equals(plain), `${enc.length}/${plain.length}`);
    } catch (e) {
        ok('tsdk.wasm 加密', false, e.message);
    }
    // 作物表
    ok('作物表', PLANT_BY_SEED.size > 100 && FRUIT_SET.size > 100, `${PLANT_BY_SEED.size}/${FRUIT_SET.size}`);
    log(fail ? `—— 自检失败 ${fail} 项 ——` : '—— 自检全部通过 ——');
    return fail;
}

// ============================================================================
// 十四、入口
// ============================================================================
function banner() {
    log('============================================================');
    log(' QQ经典农场 全自动脚本 · 青龙/呆呆面板');
    log(` 版本 ${CFG.version} | 平台 ${CFG.platform} | ${CFG.osType} | 模式 ${CFG.mode}`);
    log(` 种植策略 ${CFG.strategy} | 施肥 ${CFG.fertilizer} | 好友 ${CFG.autoFriend ? '开' : '关'} x${CFG.friendMax}`);
    log('============================================================');
}

async function main() {    const argv = process.argv.slice(2);
    if (argv.includes('selftest') || argv.includes('--selftest')) {
        const f = await selftest(argv.includes('--offline'));
        process.exit(f ? 1 : 0);
    }
    banner();
    try {
        await initCrypto();
    } catch (e) {
        logErr('加密模块初始化失败，脚本无法与服务器通信: ' + e.message);
        process.exit(1);
    }

    // Account source: complete URL, explicit code, or a private code file.
    const urlList = String(CFG.urls || '').split(/[\n\r|]+/).map(s => s.trim()).filter(Boolean);
    let codes = String(CFG.codes || '').split(/[&\n\r,;|]+/).map(s => s.trim()).filter(Boolean);

    if (!urlList.length && !codes.length && CFG.codeFile) {
        try {
            const lines = fs.readFileSync(CFG.codeFile, 'utf8').trim().split('\n').filter(Boolean);
            const last = lines[lines.length - 1] || '';
            const parts = last.split('\t');
            const code = (parts.length >= 2 ? parts[1] : last).trim();
            if (code) {
                codes = [code];
                log('已从配置文件读取登录凭据');
            }
        } catch (e) {
            logWarn('读取 code 文件失败: ' + e.message);
        }
    }

    if (!urlList.length && !codes.length) {
        logErr('未配置登录信息。');
        log('请任选一种方式：');
        log('  1) 【最稳】抓包拿到整条 wss 地址（wss://gate-obt.nqf.qq.com/prod/ws?...&code=...&openid=...），');
        log('     整条粘到环境变量 QQFARM_URL；长期运行时每个账号使用独立进程和状态目录。');
        log('  2) 只填 code：QQFARM_CODE=xxx（新版网关还需要 QQFARM_OPENID，可从 wss 地址里取一次长期复用）');
        log('  公开版本停用了实验性扫码与原始响应诊断。');
        process.exit(1);
    }

    const accounts = [];
    for (const u of urlList) {
        let code = '';
        try { code = new URL(u).searchParams.get('code') || ''; } catch (_) { /* ignore */ }
        accounts.push({ code, url: u });
    }
    for (const c of codes) accounts.push({ code: c, url: '' });
    const oids = String(CFG.openid || '').split(/[&\n\r,;|]+/).map(s => s.trim()).filter(Boolean);
    log(`共 ${accounts.length} 个账号待运行${oids.length ? '（openid 已配置 ' + oids.length + ' 个）' : ''}`);

    const results = [];
    for (let i = 0; i < accounts.length; i++) {
        const r = await runAccount(accounts[i].code, i + 1, accounts[i].url, oids[i] || oids[0] || '');
        results.push(r);
        if (r.error) logWarn(`账号${i + 1} 结束（有错误）`);
        if (i < accounts.length - 1) await sleep(2000);
    }

    log('============================================================');
    log('运行汇总：');
    for (const line of buildReport(results).split('\n')) log(line);
    log('============================================================');

    const allDead = results.length && results.every(r => r.codeDead || r.error === 'code-dead');
    if (allDead) {
        // 全部账号都是 code 失效：不要每 5 分钟推一次「会话结束 0 收益」，改成低频提醒换 code
        notifyDeadCodeOnce();
    } else {
        await notifyAll(results);
    }
    // 有失败账号时返回非 0，方便面板看状态
    // 退出码：0 正常；2 有账号出错；43 code 已失效（守护脚本据此暂停重试）
    if (allDead) process.exit(43);
    process.exit(results.some(r => r.error) ? 2 : 0);
}

// code 失效时的低频提醒（默认 6 小时最多一次，避免守护每 5 分钟拉一次就推一次）
function notifyDeadCodeOnce() {
    if (!CFG.notify) return;
    const f = path.join(stateDir(), 'dead-notify.stamp');
    const everyMs = Math.max(10, CFG.deadNotifyMin) * 60000;
    let last = 0;
    try { last = parseInt(fs.readFileSync(f, 'utf8'), 10) || 0; } catch (_) { }
    if (last && Date.now() - last < everyMs) {
        logDbg(`code 失效提醒已推送过（${new Date(last).toLocaleString()}），本次不重复推`);
        return;
    }
    try { fs.writeFileSync(f, String(Date.now())); } catch (_) { }
    notifyDrop('⚠️ QQ农场需要换 code',
        '当前 code 被网关拒绝（400 missing openid parameter），脚本已暂停重试。\n' +
        '重新获取游戏登录连接，更新 QQFARM_URL 后重启进程。',
        'timeSensitive');
}

if (require.main === module) {
    process.umask(0o077);
    main().catch(e => {
        logErr('未捕获异常: ' + (e && e.stack || e));
        process.exit(1);
    });
}

module.exports = {
    redactSensitive, CFG, pbEncode, pbDecode, analyzeLands, plantNameBySeed, encryptBody, decryptBody,
    initCrypto, FarmClient, MiniWS, createWS, selftest,
    queryFriendStatuses, selectStealableFriends, loadFriendGids, doFriends,
    sellFruits,
    pickSeedsFromBag, plantLands,
    requireRecoveredConnection, abortStalledConnection,
    runRanchCycle, stateDir,
};
