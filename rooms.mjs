import { DurableObject } from 'cloudflare:workers';

export const MAIN = 'main';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const privateId = new RegExp('^' + uuid + '$');
const invitation = new RegExp('^(' + uuid + ')\\.([a-f0-9]{48})$');

export const isPrivateRoom = value => typeof value === 'string' && privateId.test(value);
export const isRoom = value => value === MAIN || isPrivateRoom(value);
export const isMemberId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isCapacity = value => Number.isSafeInteger(value) && value >= 2;
export const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export const digest = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
export const parseInvite = value => typeof value === 'string' ? invitation.exec(value) : null;

// The directory is keyed by the member. Admissions and capacity remain in the room.
export class RoomDirectory extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        this.sql.exec(`CREATE TABLE IF NOT EXISTS creations (nonce TEXT PRIMARY KEY, room TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS joined (room TEXT PRIMARY KEY, title TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS membership_versions (room TEXT PRIMARY KEY, version INTEGER NOT NULL);`);
    }
    allocate(nonce) {
        return this.ctx.storage.transactionSync(() => {
            const existing = this.sql.exec('SELECT room FROM creations WHERE nonce=?', nonce).toArray()[0];
            if (existing) return existing.room;
            const room = crypto.randomUUID();
            this.sql.exec('INSERT INTO creations(nonce,room) VALUES(?,?)', nonce, room);
            return room;
        });
    }
    syncMembership(id, title, version) {
        this.ctx.storage.transactionSync(() => {
            const previous = this.sql.exec('SELECT version FROM membership_versions WHERE room=?', id).toArray()[0];
            // A retry can reach the directory after a later leave or rejoin has already arrived.
            if (previous && previous.version >= version) return;
            if (title === null) this.sql.exec('DELETE FROM joined WHERE room=?', id);
            else this.sql.exec('INSERT OR IGNORE INTO joined(room,title,at) VALUES(?,?,?)', id, title, Date.now());
            this.sql.exec('INSERT OR REPLACE INTO membership_versions(room,version) VALUES(?,?)', id, version);
        });
    }
    list() {
        return this.sql.exec('SELECT room AS id,title FROM joined ORDER BY at,room').toArray();
    }
}