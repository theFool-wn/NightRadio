import { isMemberId } from './rooms.mjs';

export const historyPolicy = {
    page: 60,
    batch: 40,
    archiveMs: 60_000,
    retryMs: 30_000,
    cacheRows: 120,
    cacheMs: 86_400_000,
    readParts: 4
};
export const MESSAGE_FIELDS = 'id, author, time, content';
const ARCHIVE_FIELDS = MESSAGE_FIELDS + ', nonce';
const MAX_PAGE_BYTES = 1048576 - 128;
const PRUNE_BATCH = 64;
const MAINTENANCE_MS = 1000;
const encoder = new TextEncoder();

function base64(text) {
    const bytes = encoder.encode(text);
    let raw = '';
    for (let i = 0; i < bytes.length; i += 0x4000)
        raw += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
    return btoa(raw);
}

function verifyRows(rows, first, last, seed = false) {
    if (!Array.isArray(rows) || !rows.length || (last !== undefined && rows.length !== last - first + 1))
        throw Error('Invalid archive range');
    let next = first;
    for (const row of rows) {
        const author = (seed && row?.author === 'legacy' && row.nonce === null) ||
            (isMemberId(row?.author) && typeof row.nonce === 'string');
        if (!author || row.id !== next++ || typeof row.content !== 'string' || !Number.isFinite(Date.parse(row.time)))
            throw Error('Invalid archive row');
    }
}

const publicRow = ({ id, author, time, content }) => ({ id, author, time, content });

export class RoomHistory {
    constructor(room) {
        this.room = room;
        this.sql = room.sql;
        this.policy = historyPolicy;
        this.reads = new Map();
        if (!this.sql.exec('PRAGMA table_info(messages)').toArray().some(column => column.name === 'cached_until'))
            this.sql.exec('ALTER TABLE messages ADD COLUMN cached_until INTEGER NOT NULL DEFAULT 0');
        this.sql.exec(`CREATE TABLE IF NOT EXISTS archive_parts (
            part INTEGER PRIMARY KEY, first_id INTEGER NOT NULL, last_id INTEGER NOT NULL);
            CREATE UNIQUE INDEX IF NOT EXISTS archive_part_first ON archive_parts(first_id);
            CREATE TABLE IF NOT EXISTS send_receipts (
                author TEXT NOT NULL, nonce TEXT NOT NULL, id INTEGER NOT NULL,
                time TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(author,nonce));
            CREATE INDEX IF NOT EXISTS receipt_expiry ON send_receipts(expires);
            CREATE INDEX IF NOT EXISTS receipt_author_time ON send_receipts(author,time);`);
    }
    lastId() {
        return Math.max(this.room.get('lastMessageId'), this.room.get('archived'),
            this.sql.exec('SELECT id FROM messages ORDER BY id DESC LIMIT 1').toArray()[0]?.id || 0);
    }
    hasPending() {
        return this.lastId() > this.room.get('archived');
    }
    partFor(id) {
        const part = this.sql.exec('SELECT * FROM archive_parts WHERE first_id<=? ORDER BY first_id DESC LIMIT 1', id).toArray()[0];
        if (!part || part.last_id < id) throw Error('Archive part missing from index');
        return part;
    }
    isPublicSeed(part) {
        return part === 1 && !this.room.room();
    }
    async readPart(index, verify) {
        let pending = this.reads.get(index.part);
        if (!pending) {
            pending = (async () => {
                await verify();
                const res = await this.room.github(this.room.partPath(index.part));
                if (!res.ok) throw Error('Archive part unavailable');
                const rows = await res.json();
                verifyRows(rows, index.first_id, index.last_id, this.isPublicSeed(index.part));
                return rows;
            })().finally(() => this.reads.delete(index.part));
            this.reads.set(index.part, pending);
        }
        return pending;
    }
    rememberPart(part, rows) {
        if (rows.length)
            this.sql.exec('INSERT OR REPLACE INTO archive_parts(part,first_id,last_id) VALUES(?,?,?)',
                part, rows[0].id, rows.at(-1).id);
    }
    recordArchive(part, rows) {
        this.rememberPart(part, rows);
        this.room.set('archived', rows.at(-1)?.id || 0);
        this.room.set('part', part);
    }
    async initialize() {
        const room = this.room;
        await room.verifyRepository();
        if (!room.get('seeded')) {
            room.ctx.storage.transactionSync(() => {
                room.set('publicLayout', 1);
                room.set('seeded', 1);
                room.set('historyIndexed', 1);
            });
        }
        // A fresh object recovers the part index without re-importing the message bodies.
        for (let i = 0; i < 12; i++) {
            const part = room.get('part') + 1;
            const res = await room.github(room.partPath(part));
            if (res.status === 404) {
                room.set('ready', 1);
                return;
            }
            if (!res.ok) throw Error('Archive unavailable');
            const rows = await res.json();
            verifyRows(rows, room.get('archived') + 1, undefined, this.isPublicSeed(part));
            room.ctx.storage.transactionSync(() => this.recordArchive(part, rows));
        }
        throw Error('Restore in progress');
    }
    checkStoredRows(rows) {
        const stored = this.sql.exec('SELECT ' + ARCHIVE_FIELDS + ' FROM messages WHERE id>=? AND id<=? ORDER BY id',
            rows[0].id, rows.at(-1).id).toArray();
        if (stored.length !== rows.length || stored.some((row, index) => {
            const archived = rows[index];
            return row.id !== archived.id || row.author !== archived.author || row.nonce !== archived.nonce ||
                row.content !== archived.content || row.time !== archived.time;
        })) throw Error('Existing SQLite rows and archive differ');
    }
    async beginIndexing() {
        const room = this.room;
        if (room.get('historyIndexed') || room.get('historyIndexAt') || room.isDeleted()) return;
        if (!room.get('archived')) {
            room.set('historyIndexed', 1);
            return;
        }
        const due = Date.now() + MAINTENANCE_MS;
        await room.wakeBy(due);
        if (!room.get('historyIndexed') && !room.get('historyIndexAt')) room.set('historyIndexAt', due);
    }
    async buildIndex() {
        const room = this.room;
        let through = room.get('historyIndexThrough');
        let part = room.get('historyIndexPart');
        let verified;
        const verify = () => verified ??= room.verifyRepository();
        for (let i = 0; i < this.policy.readParts && part < room.get('part'); i++) {
            const next = part + 1;
            const known = this.sql.exec('SELECT * FROM archive_parts WHERE part=?', next).toArray()[0];
            let rows;
            if (known) {
                if (known.first_id !== through + 1 || known.last_id > room.get('archived'))
                    throw Error('Archive index is inconsistent');
                through = known.last_id;
            } else {
                await verify();
                const res = await room.github(room.partPath(next));
                if (!res.ok) throw Error('Archive part unavailable');
                rows = await res.json();
                verifyRows(rows, through + 1, undefined, this.isPublicSeed(next));
                this.checkStoredRows(rows);
                through = rows.at(-1).id;
                if (through > room.get('archived')) throw Error('Invalid archive range');
            }
            part = next;
            room.ctx.storage.transactionSync(() => {
                if (rows) this.rememberPart(next, rows);
                room.set('historyIndexThrough', through);
                room.set('historyIndexPart', part);
            });
        }
        if (part !== room.get('part')) {
            room.set('historyIndexAt', Date.now() + MAINTENANCE_MS);
            return;
        }
        if (through !== room.get('archived')) throw Error('Archive index does not cover the stored history');
        room.ctx.storage.transactionSync(() => {
            this.sql.exec('UPDATE messages SET cached_until=? WHERE id>? AND id<=? AND cached_until=0',
                Date.now() + this.policy.cacheMs, through - this.policy.cacheRows, through);
            room.set('historyIndexed', 1);
            room.set('historyIndexAt', 0);
        });
    }
    async page(after, before) {
        const { room, policy } = this;
        const newest = this.lastId();
        const forward = after !== undefined;
        if ((forward && after >= newest) || (!forward && (newest === 0 || before <= 1)))
            return { messages: [], more: false };
        const start = forward ? after + 1 : Math.min(newest, (before ?? newest + 1) - 1);
        const low = forward ? start : Math.max(1, start - policy.page + 1);
        const high = forward ? Math.min(newest, start + policy.page - 1) : start;
        const local = this.sql.exec(`SELECT ${MESSAGE_FIELDS} FROM messages WHERE id BETWEEN ? AND ?
            AND (?=0 OR id>? OR cached_until>?)`,
            low, high, room.get('historyIndexed'), room.get('archived'), Date.now()).toArray();
        const byId = new Map(local.map(row => [row.id, row]));
        const messages = [];
        const fetched = [];
        let bytes = 0;
        let count = 0;
        let verified;
        let archiveUnavailable = false;
        let id = start;
        const step = forward ? 1 : -1;
        for (; id >= low && id <= high; id += step) {
            if (!byId.has(id)) {
                if (count === policy.readParts) break;
                try {
                    const rows = await this.readPart(this.partFor(id), () => verified ??= room.verifyRepository());
                    count++;
                    fetched.push(...rows.filter(row => row.id >= low && row.id <= high));
                    for (const row of rows) byId.set(row.id, publicRow(row));
                } catch {
                    archiveUnavailable = true;
                    break;
                }
            }
            const row = byId.get(id);
            const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
            if (bytes + size > MAX_PAGE_BYTES) {
                if (messages.length === 0) return { tooLarge: true };
                break;
            }
            bytes += size;
            messages.push(row);
        }
        if (fetched.length) {
            try {
                await this.warm(fetched);
            } catch (error) {
                console.warn('History cache unavailable', String(error.message).slice(0, 80));
            }
        }
        return {
            messages: forward ? messages : messages.reverse(),
            more: forward ? id <= newest : id >= 1,
            ...(archiveUnavailable ? { archiveUnavailable: true } : {})
        };
    }
    async warm(rows) {
        const room = this.room;
        const oldest = room.get('archived') - this.policy.cacheRows;
        const recent = rows.filter(row => row.id > oldest);
        if (!room.get('historyIndexed') || !recent.length || room.isDeleted()) return;
        const expires = Date.now() + this.policy.cacheMs;
        await room.wakeBy(expires);
        if (room.isDeleted()) return;
        room.ctx.storage.transactionSync(() => {
            const floor = room.get('archived') - this.policy.cacheRows;
            const now = Date.now();
            const archived = room.get('archived');
            for (const row of recent) {
                if (row.id <= floor || row.id > archived) continue;
                this.sql.exec('DELETE FROM messages WHERE id=? AND id<=? AND cached_until<=?', row.id, archived, now);
                this.sql.exec(`INSERT OR IGNORE INTO messages(id,author,time,content,nonce,cached_until) VALUES(?,?,?,?,?,?)`,
                    row.id, row.author, row.time, row.content, row.nonce, expires);
            }
        });
    }
    receipt(author, nonce) {
        return this.sql.exec('SELECT id FROM send_receipts WHERE author=? AND nonce=? AND expires>?',
            author, nonce, Date.now()).toArray()[0];
    }
    async retryRow(receipt, author, nonce) {
        const rows = await this.readPart(this.partFor(receipt.id), () => this.room.verifyRepository());
        const row = rows.find(row => row.id === receipt.id && row.author === author && row.nonce === nonce);
        if (!row) throw Error('Archive receipt does not match');
        return publicRow(row);
    }
    latestReceiptTime(author) {
        return this.sql.exec('SELECT time FROM send_receipts WHERE author=? ORDER BY time DESC LIMIT 1',
            author).toArray()[0]?.time;
    }
    append(author, time, content, nonce) {
        const { room, policy } = this;
        return room.ctx.storage.transactionSync(() => {
            const id = this.lastId() + 1;
            const row = this.sql.exec('INSERT INTO messages(id,author,time,content,nonce) VALUES(?,?,?,?,?) RETURNING ' +
                MESSAGE_FIELDS, id, author, time, content, nonce).one();
            const now = Date.parse(time);
            const normal = room.get('archiveAt') || now + policy.archiveMs;
            const due = id - room.get('archived') >= policy.batch && !room.get('failures') ? Math.min(normal, now + 1) : normal;
            room.set('lastMessageId', id);
            room.set('archiveAt', due);
            return { row, due };
        });
    }
    async archive() {
        const { room, policy } = this;
        const start = room.get('archived');
        const pending = room.get('pendingEnd');
        const rows = this.sql.exec('SELECT ' + ARCHIVE_FIELDS + ' FROM messages WHERE id>? AND id<=? ORDER BY id LIMIT ?',
            start, pending || Number.MAX_SAFE_INTEGER, policy.batch).toArray();
        if (!rows.length) {
            room.set('archiveAt', 0);
            return;
        }
        const end = rows.at(-1).id;
        room.set('pendingEnd', pending || end);
        try {
            verifyRows(rows, start + 1, pending || undefined);
            await room.verifyRepository();
            const part = room.get('part') + 1;
            const path = room.partPath(part);
            const bytes = JSON.stringify(rows, null, 2) + '\n';
            const existing = await room.github(path);
            if (existing.status === 404) {
                const put = await room.github(path, {
                    method: 'PUT',
                    body: JSON.stringify({
                        branch: room.env.GITHUB_BRANCH, message: 'Archive chat batch ' + part,
                        content: base64(bytes)
                    })
                });
                if (!put.ok) throw Error('Archive write ' + put.status);
            } else if (!existing.ok || await existing.text() !== bytes) throw Error('Archive conflict or read failure');
            room.ctx.storage.transactionSync(() => {
                this.recordArchive(part, rows);
                this.sql.exec('UPDATE messages SET cached_until=? WHERE id>? AND id<=?',
                    Date.now() + policy.cacheMs, start, end);
                room.set('pendingEnd', 0);
                room.set('failures', 0);
                const first = this.sql.exec('SELECT time FROM messages WHERE id>? ORDER BY id LIMIT 1', end).toArray()[0];
                const now = Date.now();
                const full = this.lastId() - end >= policy.batch;
                room.set('archiveAt', first ? full ? now + 1 : Math.max(now + 1, Date.parse(first.time) + policy.archiveMs) : 0);
            });
        } catch (error) {
            const failures = Math.min(7, room.get('failures') + 1);
            room.set('failures', failures);
            room.set('archiveAt', Date.now() + Math.min(3600000, policy.retryMs * 2 ** failures));
            console.error('Archive pending', String(error.message).slice(0, 80));
        }
    }
    prune(now) {
        const { room, policy } = this;
        const deleted = room.isDeleted();
        const archived = room.get('archived');
        if (deleted ? this.hasPending() : !room.get('historyIndexed')) return 0;
        const oldest = deleted ? archived : archived - policy.cacheRows;
        const predicate = 'id<=? AND (id<=? OR cached_until<=?)';
        const args = [archived, oldest, now, PRUNE_BATCH];
        room.ctx.storage.transactionSync(() => {
            const rows = this.sql.exec(`SELECT id,author,time,nonce FROM messages WHERE ${predicate} ORDER BY id LIMIT ?`,
                ...args).toArray();
            for (const row of rows) {
                const expires = Date.parse(row.time) + policy.cacheMs;
                if (!deleted && row.nonce !== null && expires > now) {
                    this.sql.exec('INSERT OR IGNORE INTO send_receipts(author,nonce,id,time,expires) VALUES(?,?,?,?,?)',
                        row.author, row.nonce, row.id, row.time, expires);
                }
            }
            this.sql.exec(`DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE ${predicate} ORDER BY id LIMIT ?)`,
                ...args);
            this.sql.exec(`DELETE FROM send_receipts WHERE (author,nonce) IN
                (SELECT author,nonce FROM send_receipts WHERE expires<=? ORDER BY expires LIMIT ?)`,
                deleted ? Number.MAX_SAFE_INTEGER : now, PRUNE_BATCH);
        });
        const nextMessage = this.sql.exec('SELECT min(cached_until) AS time FROM messages WHERE id<=?', archived).one().time;
        const nextReceipt = this.sql.exec('SELECT min(expires) AS time FROM send_receipts').one().time;
        const moreOld = this.sql.exec('SELECT 1 FROM messages WHERE id<=? LIMIT 1', oldest).toArray().length;
        const next = Math.min(nextMessage ?? Infinity, nextReceipt ?? Infinity);
        if (moreOld || (deleted && nextReceipt !== null)) return now + MAINTENANCE_MS;
        return Number.isFinite(next) ? Math.max(now + MAINTENANCE_MS, next) : 0;
    }
    maintain() {
        this.maintenance ??= this.runMaintenance().finally(() => { this.maintenance = null; });
        return this.maintenance;
    }
    async runMaintenance() {
        const room = this.room;
        if (room.get('ready') && this.hasPending() && room.get('archiveAt') <= Date.now()) await this.archive();
        if (!room.isDeleted() && !room.get('historyIndexed') && room.get('historyIndexAt') &&
            room.get('historyIndexAt') <= Date.now()) {
            try {
                await this.buildIndex();
            } catch (error) {
                room.set('historyIndexAt', Date.now() + this.policy.archiveMs);
                console.error('History index pending', String(error.message).slice(0, 80));
            }
        }
        const next = Math.min(...[
            room.get('archiveAt'), room.isDeleted() ? 0 : room.get('historyIndexAt'), this.prune(Date.now())
        ].filter(Boolean));
        if (Number.isFinite(next)) await room.wakeBy(next);
    }
}