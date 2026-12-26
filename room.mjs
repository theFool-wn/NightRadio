// Each room coordinates one SQLite database and its own immutable GitHub archive batches.
import page from './chat.html';
import client from './radio.js';
import { MESSAGE_FIELDS, RoomHistory } from './history.mjs';
import { MAIN, isRoom, isPrivateRoom, isMemberId, isCapacity, hex, digest, parseInvite } from './rooms.mjs';
export { RoomDirectory } from './rooms.mjs';

const MAX_CHARS = 2000;
const DIRECTORY_BATCH = 12;
const ROOM_OPEN = 0;
const ROOM_CLOSED = 1;
const ROOM_DELETED = 2;
const INTERNAL = 'https://gate-content.internal';
const LIVE_PROTOCOL = 'gate-live.v1';
const roomCommands = new Set([
    'create-room', 'join-room', 'leave-room', 'room-info', 'room-settings', 'rotate-invite', 'close-invite',
    'close-room', 'reopen-room', 'delete-room'
]);
const encoder = new TextEncoder();
const json = (data, status = 200) => Response.json(data, {
    status,
    headers: {
        'Cache-Control': 'no-store'
    }
});
const fail = (message, status, code) => json({
    error: message,
    code
}, status);
const noMembership = () => fail('无权访问这个房间', 403, 'not-a-member');
const closedRoom = () => fail('房间已关闭，仅可查看历史消息', 409, 'room-closed');
const deletedRoom = () => fail('房间已删除', 404, 'room-deleted');

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.origin !== INTERNAL || url.search || request.headers.has('authorization') || request.headers.has('cookie'))
            return fail('未知接口', 404);
        if (request.method === 'GET' && url.pathname === '/private/page') {
            return new Response(page, {
                headers: {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store'
                }
            });
        }
        if (request.method === 'GET' && url.pathname === '/private/radio.js') {
            return new Response(client, {
                headers: {
                    'Content-Type': 'text/javascript; charset=utf-8',
                    'Cache-Control': 'no-store'
                }
            });
        }
        if (!['/private/messages', '/private/live'].includes(url.pathname) || !['GET', 'POST'].includes(request.method))
            return fail('未知接口', 404);
        let room = MAIN;
        let body;
        if (url.pathname === '/private/live') {
            room = request.headers.get('X-Gate-Room') ?? MAIN;
        } else if (request.method === 'POST') {
            if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || ''))
                return fail('仅支持 JSON 请求', 415);
            try {
                body = await readBody(request);
            } catch {
                return fail('消息格式或大小不符合要求', 400);
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('请求格式无效', 400);
            room = body.room ?? MAIN;
            try {
                if (['rooms', 'create-room'].includes(body.action)) {
                    if (!isMemberId(body.device)) return fail('匿名身份无效', 400);
                    const directory = env.ROOM_DIRECTORY.getByName(await digest(body.device));
                    if (body.action === 'rooms') return json({ rooms: await directory.list() });
                    if (!isPrivateRoom(body.nonce)) return fail('创建编号无效', 400);
                    room = await directory.allocate(body.nonce);
                } else if (body.action === 'join-room') {
                    const invite = parseInvite(body.invite);
                    if (!invite) return fail('邀请口令格式无效', 400);
                    room = invite[1];
                }
            } catch {
                return fail('房间列表暂时不可用，请稍后重试', 503);
            }
        }
        if (!isRoom(room)) return fail('房间无效', 400);
        const headers = new Headers(request.headers);
        headers.set('X-Radio-Room', room);
        try {
            const instance = env.ROOM.getByName(room === MAIN ? MAIN : 'private:' + room);
            const forwarded = body
                ? new Request(request.url, { method: 'POST', headers, body: JSON.stringify(body) })
                : new Request(request, { headers });
            return await instance.fetch(forwarded);
        } catch {
            return fail('房间暂时不可用，请稍后重试', 503);
        }
    }
};

async function readBody(request) {
    if (!request.body) return null;
    const reader = request.body.getReader();
    const decoder = new TextDecoder('utf-8', {
        fatal: true
    });
    let text = '',
        size = 0;
    try {
        for (;;) {
            const {
                done,
                value
            } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 16384) {
                await reader.cancel();
                throw Error('Body too large');
            }
            text += decoder.decode(value, {
                stream: true
            });
        }
        return JSON.parse(text + decoder.decode());
    } finally {
        reader.releaseLock();
    }
}

export class Room {
    constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
        this.sql = ctx.storage.sql;
        this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, author TEXT NOT NULL, time TEXT NOT NULL,
      content TEXT NOT NULL, nonce TEXT, cached_until INTEGER NOT NULL DEFAULT 0, UNIQUE(author,nonce));
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS private_room (id TEXT PRIMARY KEY, title TEXT NOT NULL,
        owner TEXT NOT NULL, capacity INTEGER NOT NULL, invite_hash TEXT);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS membership_sync (id TEXT PRIMARY KEY, version INTEGER NOT NULL, pending INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS pending_membership ON membership_sync(id) WHERE pending=1;
      CREATE INDEX IF NOT EXISTS author_time ON messages(author,time);`);
        this.history = new RoomHistory(this);
    }
    get(k) {
        return this.sql.exec('SELECT n FROM meta WHERE k=?', k).toArray()[0]?.n || 0;
    }
    set(k, n) {
        this.sql.exec('INSERT OR REPLACE INTO meta(k,n) VALUES(?,?)', k, n);
    }
    room() {
        return this.sql.exec('SELECT * FROM private_room').toArray()[0];
    }
    isDeleted() {
        return this.get('roomState') === ROOM_DELETED;
    }
    usesOldPublicArchive() {
        return !this.room() && this.get('seeded') === 1 && this.get('publicLayout') !== 1;
    }
    hasMember(member) {
        return Boolean(this.sql.exec('SELECT 1 FROM members WHERE id=?', member).toArray()[0]);
    }
    memberCount() {
        return this.sql.exec('SELECT count(*) AS n FROM members').one().n;
    }
    roomInfo(member) {
        const { id, title, owner, capacity, invite_hash } = this.room();
        return {
            id, title, capacity, members: this.memberCount(), owner: owner === member,
            inviteOpen: Boolean(invite_hash), closed: this.get('roomState') === ROOM_CLOSED
        };
    }
    async wakeBy(when) {
        await this.ctx.storage.transaction(async storage => {
            const next = await storage.getAlarm();
            if (next === null || next > when) await storage.setAlarm(when);
        });
    }
    stageMembership(member) {
        this.sql.exec(`INSERT INTO membership_sync(id,version,pending) VALUES(?,1,1)
            ON CONFLICT(id) DO UPDATE SET version=version+1,pending=1`, member);
    }
    async publishMembership(member) {
        const change = this.sql.exec('SELECT version FROM membership_sync WHERE id=? AND pending=1', member).toArray()[0];
        if (!change) return;
        const { id, title } = this.room();
        const directory = this.env.ROOM_DIRECTORY.getByName(member);
        await directory.syncMembership(id, this.hasMember(member) ? title : null, change.version);
        this.sql.exec('UPDATE membership_sync SET pending=0 WHERE id=? AND version=?', member, change.version);
    }
    async publishDirectoryBatch() {
        const pending = this.sql.exec('SELECT id FROM membership_sync WHERE pending=1 ORDER BY id LIMIT ?', DIRECTORY_BATCH).toArray();
        const results = await Promise.allSettled(pending.map(({ id }) => this.publishMembership(id)));
        return results.some(result => result.status === 'rejected');
    }
    async membershipResult(member, response) {
        if (!response.ok) return response;
        try {
            await this.publishMembership(member);
        } catch {
            return fail('房间成员已更新，列表正在同步，请稍后重试', 503);
        }
        return response;
    }
    async leaveRoom(member) {
        await this.wakeBy(Date.now() + 5000);
        const response = this.ctx.storage.transactionSync(() => {
            if (this.get('roomState') === ROOM_DELETED) return deletedRoom();
            if (this.hasMember(member)) {
                this.sql.exec('DELETE FROM members WHERE id=?', member);
                this.stageMembership(member);
            } else if (!this.sql.exec('SELECT 1 FROM membership_sync WHERE id=?', member).toArray().length) {
                return noMembership();
            }
            return json({ left: true });
        });
        if (response.ok) {
            for (const ws of this.ctx.getWebSockets()) {
                const info = this.socketInfo(ws);
                if (info?.member === member) this.closeSocket(ws, 4001, 'Room membership ended');
                else if (info && !info.member) this.closeSocket(ws, 1000, 'Room permissions changed');
            }
        }
        return this.membershipResult(member, response);
    }
    changeRoomState(next, member, epoch) {
        const before = this.get('roomState');
        if (before === ROOM_DELETED) return deletedRoom();
        if (before !== next) {
            this.ctx.storage.transactionSync(() => {
                this.set('roomState', next);
                this.set('roomStateVersion', this.get('roomStateVersion') + 1);
                this.sql.exec('UPDATE private_room SET invite_hash=NULL');
            });
            this.checkLiveSockets(epoch, true);
        }
        return json({ room: this.roomInfo(member) });
    }
    async deleteRoom() {
        await this.wakeBy(Date.now() + 5000);
        this.ctx.storage.transactionSync(() => {
            if (this.get('roomState') === ROOM_DELETED) return;
            this.set('roomState', ROOM_DELETED);
            this.sql.exec('UPDATE private_room SET invite_hash=NULL');
            this.sql.exec(`INSERT INTO membership_sync(id,version,pending)
                SELECT id,1,1 FROM members WHERE true
                ON CONFLICT(id) DO UPDATE SET version=version+1,pending=1`);
            this.sql.exec('DELETE FROM members');
        });
        for (const ws of this.ctx.getWebSockets()) this.closeSocket(ws, 4003, 'Room deleted');
        await this.publishDirectoryBatch();
        return json({ deleted: true });
    }
    async manageRoom(id, body, member, epoch) {
        if (id === MAIN) return fail('请选择私有房间', 400);
        if (body.action === 'create-room') {
            const title = typeof body.title === 'string' ? body.title.trim() : '';
            const capacity = body.capacity === undefined ? 2 : body.capacity;
            if (!isCapacity(capacity) || title.length > 60) return fail('房名最多 60 字，人数至少 2 人', 400);
            await this.wakeBy(Date.now() + 5000);
            const response = this.ctx.storage.transactionSync(() => {
                const existing = this.room();
                if (existing && existing.owner !== member) return fail('无权访问这个房间', 403);
                if (this.get('roomState') === ROOM_DELETED) return deletedRoom();
                if (!existing) {
                    this.sql.exec('INSERT INTO private_room(id,title,owner,capacity) VALUES(?,?,?,?)',
                        id, title || '私聊', member, capacity);
                    this.sql.exec('INSERT INTO members(id) VALUES(?)', member);
                    // Private rooms start empty. They never import the public seed or another room's archive.
                    this.set('ready', 1);
                    this.set('historyIndexed', 1);
                }
                this.sql.exec('INSERT OR IGNORE INTO membership_sync(id,version,pending) VALUES(?,1,1)', member);
                return json({ room: this.roomInfo(member) }, existing ? 200 : 201);
            });
            return this.membershipResult(member, response);
        }
        const current = this.room();
        if (!current || current.id !== id) return fail('房间不存在', 404);
        if (body.action === 'delete-room' && current.owner === member) return this.deleteRoom();
        if (this.get('roomState') === ROOM_DELETED) return deletedRoom();
        if (body.action === 'join-room') {
            const invite = parseInvite(body.invite);
            if (!invite || invite[1] !== id) return fail('邀请口令无效', 400);
            const proof = await digest(invite[2]);
            await this.wakeBy(Date.now() + 5000);
            const response = this.ctx.storage.transactionSync(() => {
                const state = this.get('roomState');
                if (state === ROOM_DELETED) return deletedRoom();
                if (state === ROOM_CLOSED) return closedRoom();
                if (this.hasMember(member)) {
                    this.sql.exec('INSERT OR IGNORE INTO membership_sync(id,version,pending) VALUES(?,1,1)', member);
                    return json({ room: this.roomInfo(member) });
                }
                const { invite_hash, capacity } = this.room();
                const count = this.memberCount();
                if (proof !== invite_hash || count >= capacity) return fail('邀请口令已失效或房间已满', 403);
                this.sql.exec('INSERT INTO members(id) VALUES(?)', member);
                this.stageMembership(member);
                if (count + 1 === capacity) this.sql.exec('UPDATE private_room SET invite_hash=NULL');
                return json({ room: this.roomInfo(member) }, 201);
            });
            return this.membershipResult(member, response);
        }
        if (body.action === 'leave-room') {
            if (current.owner === member) return fail('房主可以关闭或删除房间', 403);
            return this.leaveRoom(member);
        }
        if (!this.hasMember(member)) return noMembership();
        if (body.action === 'room-info') return json({ room: this.roomInfo(member) });
        if (current.owner !== member) return fail('仅房主可以管理房间', 403);
        if (body.action === 'close-room') return this.changeRoomState(ROOM_CLOSED, member, epoch);
        if (body.action === 'reopen-room') return this.changeRoomState(ROOM_OPEN, member, epoch);
        if (this.get('roomState') === ROOM_CLOSED) return closedRoom();
        if (body.action === 'room-settings') {
            return this.ctx.storage.transactionSync(() => {
                const count = this.memberCount();
                if (!isCapacity(body.capacity) || body.capacity < count) return fail('上限至少 2 人且不能少于已加入人数', 400);
                this.sql.exec('UPDATE private_room SET capacity=?,invite_hash=CASE WHEN ?=? THEN NULL ELSE invite_hash END',
                    body.capacity, body.capacity, count);
                return json({ room: this.roomInfo(member) });
            });
        }
        if (body.action === 'close-invite') {
            this.sql.exec('UPDATE private_room SET invite_hash=NULL');
            return json({ room: this.roomInfo(member) });
        }
        const stateVersion = this.get('roomStateVersion');
        const code = hex(crypto.getRandomValues(new Uint8Array(24)));
        const proof = await digest(code);
        return this.ctx.storage.transactionSync(() => {
            const state = this.get('roomState');
            if (state === ROOM_DELETED) return deletedRoom();
            if (state === ROOM_CLOSED) return closedRoom();
            if (this.get('roomStateVersion') !== stateVersion) return fail('房间状态已变化，请重新生成邀请口令', 409);
            if (this.memberCount() >= this.room().capacity) return fail('请先增加人数上限', 409);
            this.sql.exec('UPDATE private_room SET invite_hash=?', proof);
            return json({ room: this.roomInfo(member), invite: id + '.' + code });
        });
    }
    roomAccess(id, member, writing) {
        if (this.room()?.id !== id) return noMembership();
        const state = this.get('roomState');
        if (state === ROOM_DELETED) return deletedRoom();
        if (!this.hasMember(member)) return noMembership();
        if (writing && state === ROOM_CLOSED) return closedRoom();
        return null;
    }
    async github(path = '', options = {}) {
        const {
            GITHUB_TOKEN,
            GITHUB_REPO,
            GITHUB_BRANCH
        } = this.env;
        if (!GITHUB_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPO)) throw Error('Missing GitHub configuration');
        const write = Boolean(options.method);
        const file = path.split('/').map(encodeURIComponent).join('/');
        const suffix = path ? '/contents/' + file + (write ? '' : '?ref=' + encodeURIComponent(GITHUB_BRANCH)) : '';
        return fetch('https://api.github.com/repos/' + GITHUB_REPO + suffix, {
            ...options,
            redirect: 'manual',
            cache: 'no-store',
            headers: {
                Authorization: 'Bearer ' + GITHUB_TOKEN,
                'User-Agent': 'night-radio-worker',
                'X-GitHub-Api-Version': '2022-11-28',
                Accept: path && !write ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
                'Content-Type': 'application/json'
            }
        });
    }
    async verifyRepository() {
        const res = await this.github();
        if (!res.ok || (await res.json()).private !== true) throw Error('Private repository required');
    }
    partPath(part) {
        const room = this.room();
        const directory = room ? 'night-radio/rooms/' + room.id : 'night-radio/public';
        return directory + '/part-' + String(part).padStart(8, '0') + '.json';
    }
    async fetch(request) {
        const room = request.headers.get('X-Radio-Room') ?? MAIN;
        if (new URL(request.url).pathname === '/private/live') return this.live(request, room);
        if (room === MAIN && this.usesOldPublicArchive())
            return fail('公共频道仍使用旧归档布局，请先核对归档和房间数据', 503);
        const epoch = request.headers.get('X-Gate-Epoch');
        let body;
        let member;
        if (request.method === 'POST') {
            if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || ''))
                return fail('仅支持 JSON 请求', 415);
            try {
                body = await readBody(request);
            } catch {
                return fail('消息格式或大小不符合要求', 400);
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('请求格式无效', 400);
            if (roomCommands.has(body.action)) {
                if (!isMemberId(body.device)) return fail('匿名身份无效', 400);
                return this.manageRoom(room, body, await digest(body.device), epoch);
            }
            if (body.action === 'list') {
                const hasAfter = Object.hasOwn(body, 'after');
                const hasBefore = Object.hasOwn(body, 'before');
                const cursor = hasAfter ? body.after : body.before;
                if (Object.keys(body).some(k => !['action', 'room', 'device', 'after', 'before'].includes(k)) ||
                    hasAfter === hasBefore || !Number.isSafeInteger(cursor) || cursor < 0)
                    return fail('游标无效', 400);
            } else if (!['send', 'history'].includes(body.action)) return fail('未知操作', 400);
        }
        if (room !== MAIN) {
            if (!isMemberId(body?.device)) return fail('匿名身份无效', 400);
            member = await digest(body.device);
            const denied = this.roomAccess(room, member, body.action === 'send');
            if (denied) return denied;
        }
        if (!this.get('ready')) {
            this.initializing ??= this.history.initialize().finally(() => {
                this.initializing = null;
            });
            await this.initializing;
        }
        await this.history.beginIndexing();
        if (body?.action === 'send') return this.post(body, epoch, room, member);
        const page = await this.history.page(body?.after, body?.before);
        if (room !== MAIN) {
            const denied = this.roomAccess(room, member, false);
            if (denied) return denied;
        }
        if (page.tooLarge) return fail('单条历史消息超过读取上限', 413);
        if (page.archiveUnavailable && !page.messages.length)
            return fail('归档历史暂时无法读取', 503, 'archive-unavailable');
        return json({
            ...page,
            ...(room === MAIN ? {} : { closed: this.get('roomState') === ROOM_CLOSED })
        });
    }
    live(request, room) {
        const grant = request.headers.get('X-Gate-Grant');
        if (!grant || !/^[a-f0-9]{64}$/.test(grant)) return fail('访问受限', 403);
        const connection = request.headers.get('X-Gate-Connection');
        if (connection !== null && !isMemberId(connection)) return fail('连接编号无效', 400);
        if (request.method === 'POST') {
            for (const ws of this.ctx.getWebSockets(connection ? 'connection:' + connection : grant))
                this.closeSocket(ws, 1000, 'Page locked');
            return new Response(null, {
                status: 204
            });
        }
        const epoch = request.headers.get('X-Gate-Epoch');
        const until = Number(request.headers.get('X-Gate-Until'));
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
            request.headers.get('Sec-WebSocket-Protocol') !== LIVE_PROTOCOL ||
            !epoch || !/^[a-zA-Z0-9_-]{1,32}$/.test(epoch) || !Number.isSafeInteger(until) || until <= Date.now())
            return fail('访问受限', 403);
        const member = request.headers.get('X-Gate-Member');
        if (room !== MAIN && (!isMemberId(member) || this.roomAccess(room, member, false))) return noMembership();

        this.checkLiveSockets(epoch);
        // Legacy upgrades lack the per-connection tag and still replace by grant.
        if (!connection) for (const ws of this.ctx.getWebSockets(grant)) this.closeSocket(ws, 1000, 'Connection replaced');
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server, connection ? [grant, 'connection:' + connection] : [grant]);
        server.serializeAttachment({
            epoch,
            until,
            ...(room === MAIN ? {} : { member })
        });
        return new Response(null, {
            status: 101,
            webSocket: client,
            headers: {
                'Sec-WebSocket-Protocol': LIVE_PROTOCOL,
                'Cache-Control': 'no-store'
            }
        });
    }
    closeSocket(ws, code, reason) {
        // Invalidate the attachment first so a transport that is still closing receives no notifications.
        try {
            ws.serializeAttachment(null);
        } catch {}
        try {
            ws.close(code, reason);
        } catch {}
    }
    socketInfo(ws) {
        try {
            return ws.deserializeAttachment();
        } catch {
            return null;
        }
    }
    checkLiveSockets(epoch, changed = false) {
        const now = Date.now();
        for (const ws of this.ctx.getWebSockets()) {
            const info = this.socketInfo(ws);
            if (!info || info.epoch !== epoch || !Number.isSafeInteger(info.until) || info.until <= now) {
                this.closeSocket(ws, 1000, 'Live authorization ended');
            } else if (changed) {
                // Only notify of a change. Message contents are still read through Gate's authenticated HTTP API.
                try {
                    ws.send('changed');
                } catch {
                    this.closeSocket(ws, 1011, 'Connection error');
                }
            }
        }
    }
    webSocketMessage(ws) {
        this.closeSocket(ws, 1008, 'Use HTTPS to send messages');
    }
    webSocketClose(ws, code, reason) {
        if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) this.closeSocket(ws, code, reason);
        else {
            try {
                ws.close();
            } catch {}
        }
    }
    webSocketError(ws) {
        this.closeSocket(ws, 1011, 'Connection error');
    }
    async post(body, epoch, room, member) {
        const device = body.device;
        if (typeof device !== 'string' || !/^[a-f0-9]{64}$/.test(device)) return fail('匿名身份无效', 400);
        const content = typeof body?.content === 'string' ? body.content.trim() : '';
        if (!content || content.length > MAX_CHARS || typeof body.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(body.nonce) ||
            Object.keys(body).some(k => !['action', 'room', 'device', 'content', 'nonce'].includes(k))) return fail('请输入 1 至 2000 个字符的文字', 400);
        const author = member || await digest(device);
        const now = Date.now();
        const wake = Math.max(now + 1, this.get('archiveAt') || now + this.history.policy.archiveMs);
        await this.wakeBy(wake);
        // A leave, close, or delete can commit while this request awaits storage.
        if (room !== MAIN) {
            const denied = this.roomAccess(room, author, true);
            if (denied) return denied;
        }
        const existing = this.sql.exec('SELECT ' + MESSAGE_FIELDS + ' FROM messages WHERE author=? AND nonce=?', author, body.nonce).toArray()[0];
        if (existing) return existing.content === content ? json(existing) : fail('发送编号冲突', 409);
        const receipt = this.history.receipt(author, body.nonce);
        if (receipt) {
            let row;
            try {
                row = await this.history.retryRow(receipt, author, body.nonce);
            } catch {
                return fail('暂时无法确认这条消息的归档，请稍后重试', 503, 'archive-unavailable');
            }
            if (room !== MAIN) {
                const denied = this.roomAccess(room, author, true);
                if (denied) return denied;
            }
            return row.content === content ? json(row) : fail('发送编号冲突', 409);
        }
        const last = this.sql.exec('SELECT time FROM messages WHERE author=? ORDER BY time DESC LIMIT 1', author).toArray()[0];
        const lastSent = Math.max(Date.parse(last?.time) || 0, Date.parse(this.history.latestReceiptTime(author)) || 0);
        if (Date.now() - lastSent < 1000)
            return Response.json({
                error: '发言太快，请稍等一秒'
            }, {
                status: 429,
                headers: {
                    'Cache-Control': 'no-store',
                    'Retry-After': '1'
                }
            });
        const time = new Date().toISOString();
        const { row, due } = this.history.append(author, time, content, body.nonce);
        if (due < wake) await this.wakeBy(due);
        this.checkLiveSockets(epoch, true);
        return json(row, 201);
    }
    async alarm() {
        const directoryFailed = await this.publishDirectoryBatch();
        if (this.usesOldPublicArchive()) return;
        await this.history.maintain();
        if (this.isDeleted() && !this.history.hasPending())
            this.sql.exec('DELETE FROM membership_sync WHERE pending=0');
        if (this.sql.exec('SELECT 1 FROM membership_sync WHERE pending=1 LIMIT 1').toArray().length)
            await this.wakeBy(Date.now() + (directoryFailed ? 30000 : 1000));
    }
}