'use strict';
// Loaded by Gate as a self-contained, authenticated browser module.
const $ = id => document.getElementById(id);
const stream = $('stream'),
    draft = $('draft'),
    messages = new Map();
const localTime = new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
});
const localDay = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short'
});
const zone = localTime.resolvedOptions().timeZone;
$('zone').textContent = '本地时间 · ' + zone;
let device, me, moreBefore = false,
    loaded = false,
    busy = false,
    olderBusy = false,
    pollTimer;
let socket, connecting = false,
    reconnectTimer, reconnectDelay = 2000,
    lastSync = 0;
let refreshing = false,
    dirty = false,
    pending = null,
    stopped = false;
const publicRoom = {
    id: 'main',
    title: '公共频道'
};
const defaultPrivateTitle = '私聊频道';
const roomLists = [$('roomList'), $('dialogRoomList')];
const roomListObserver = new ResizeObserver(entries => {
    for (const { target } of entries) updateRoomListEdges(target);
});
const rooms = new Map();
const drafts = new Map();
const deletedRooms = new Set();
let room = publicRoom,
    roomVersion = 0,
    roomListRequest = 0,
    roomReadOnly = false,
    roomBusy = false,
    pendingRoomAction,
    creation;

function state(title, kind) {
    $('status').textContent = title;
    $('status').dataset.state = kind;
}

function notice(s) {
    $('notice').textContent = s;
    $('notice').hidden = !s;
}

const archiveNotice = '归档历史暂时无法读取，可以稍后重试';
function showArchiveStatus(unavailable) {
    if (unavailable) notice(archiveNotice);
    else if ($('notice').textContent === archiveNotice) notice('');
}

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function hex(bytes) {
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function label(id) {
    return id === 'legacy' ? '历史匿名' : '旅人 ' + id.slice(0, 6).toUpperCase();
}

function avatar(id) {
    const seed = id === 'legacy' ? 'a970c0e70a20' : id;
    const colors = [
        ['#e0e5fc', '#575cab'],
        ['#d7e9e2', '#46796f'],
        ['#fae2d1', '#a36143'],
        ['#ece0ef', '#886390']
    ];
    const [bg, fg] = colors[parseInt(seed.slice(0, 2), 16) % colors.length];
    const a = el('span', 'avatar');
    a.style.background = bg;
    a.setAttribute('aria-hidden', 'true');
    for (let y = 0; y < 5; y++)
        for (let x = 0; x < 5; x++) {
            const bit = el('i');
            const n = parseInt(seed[(y + 2) % seed.length], 16);
            if ((n & (1 << Math.min(x, 4 - x))) || (x === 2 && y === 2)) bit.style.background = fg;
            a.append(bit);
        }
    return a;
}

function snap() {
    stream.scrollTop = stream.scrollHeight;
    $('jump').hidden = true;
}

function render(mode = 'keep') {
    const pinned = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 52;
    const previousHeight = stream.scrollHeight,
        previousTop = stream.scrollTop;
    const rows = [...messages.values()].sort((a, b) => a.id - b.id),
        fragment = document.createDocumentFragment();
    let day = '';
    for (const row of rows) {
        const date = new Date(row.time),
            d = localDay.format(date);
        if (d !== day) {
            fragment.append(el('div', 'date', d));
            day = d;
        }
        const mine = row.author === me,
            article = el('article', 'row' + (mine ? ' mine' : ''));
        const box = el('div', 'msg'),
            meta = el('div', 'meta'),
            time = el('time', '', localTime.format(date));
        time.dateTime = row.time;
        time.title = date.toLocaleString('zh-CN', {
            timeZoneName: 'short'
        }) + ' · ' + row.time;
        meta.append(el('b', '', mine ? '我 · ' + label(me) : label(row.author)), time);
        box.append(meta, el('div', 'bubble', row.content));
        article.append(avatar(row.author), box);
        fragment.append(article);
    }
    $('messages').replaceChildren(fragment);
    $('empty').hidden = !!rows.length;
    if (loaded) $('empty').textContent = '频道里还没有消息，来写下第一条吧';
    $('older').hidden = !moreBefore;
    if (mode === 'older') stream.scrollTop = previousTop + stream.scrollHeight - previousHeight;
    else if (mode === 'bottom' || pinned) snap();
    else if (mode === 'new') $('jump').hidden = false;
}

function controls() {
    if (stopped) return;
    $('send').disabled = !loaded || busy || roomReadOnly || !draft.value.trim();
    $('count').textContent = draft.value.length + ' / 2000';
}

function setRoomReadOnly(closed) {
    roomReadOnly = closed;
    draft.readOnly = closed;
    $('roomReadOnly').hidden = !closed;
    controls();
}

function liveReady() {
    return socket?.readyState === WebSocket.OPEN;
}

function onVisible() {
    if (!document.hidden && !stopped) {
        refresh();
        connect();
    }
}

function onAvailabilityChanged() {
    if (document.hidden || stopped) return;
    onVisible();
    void loadRooms().catch(() => {});
}

function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(reconnectTimer);
    socket?.close();
    socket = null;
    document.removeEventListener('visibilitychange', onAvailabilityChanged);
    window.removeEventListener('online', onAvailabilityChanged);
    roomListObserver.disconnect();
    for (const list of roomLists) list.removeEventListener('scroll', onRoomListScroll);
    messages.clear();
    rooms.clear();
    drafts.clear();
    deletedRooms.clear();
    $('inviteCode').value = '';
    draft.value = '';
    device = '';
    pending = null;
}
window.addEventListener('gate:lock', stop, {
    once: true
});
async function api(body) {
    if (stopped || !window.gateAccess) throw Error('页面已锁定');
    const res = await window.gateAccess.request('/_app/messages', {
        ...(body === undefined ? {} : {
            method: 'POST',
            json: body
        }),
        signal: AbortSignal.timeout(15000)
    });
    if (stopped) throw Error('页面已锁定');
    const data = await res.json().catch(() => null);
    if (res.status === 401 || (res.status === 403 && !data)) {
        state('访问受限', 'problem');
        notice('页面已锁定，请重新进入并验证密码');
        $('send').disabled = true;
        stop();
        throw Error('页面已锁定');
    }
    if (stopped) throw Error('页面已锁定');
    if (!res.ok) throw Object.assign(new Error(data?.error || '请求失败'), { code: data?.code });
    return data;
}

function roomRequest(body) {
    return api(room.id === 'main' ? body : {
        ...body,
        room: room.id,
        device
    });
}
let cursor = 0;
async function refresh() {
    if (stopped) return;
    dirty = true;
    if (refreshing) return;
    refreshing = true;
    const version = roomVersion;
    let archiveUnavailable = false;
    try {
        while (dirty && !stopped) {
            dirty = false;
            const initial = !loaded;
            const data = await roomRequest(initial ? (room.id === 'main' ? undefined : {
                action: 'history'
            }) : {
                action: 'list',
                after: cursor
            });
            if (stopped || version !== roomVersion) return;
            archiveUnavailable = data.archiveUnavailable === true;
            setRoomReadOnly(data.closed === true);
            for (const row of data.messages) {
                messages.set(row.id, row);
                cursor = Math.max(cursor, row.id);
            }
            if (initial) moreBefore = data.more;
            else if (data.more && !archiveUnavailable) dirty = true;
            loaded = true;
            if (initial || data.messages.length) render(initial ? 'bottom' : 'new');
            showArchiveStatus(archiveUnavailable);
            if (archiveUnavailable) break;
        }
        if (!stopped && version === roomVersion) {
            lastSync = archiveUnavailable ? 0 : Date.now();
            state(liveReady() ? '实时连接' : '定时同步', 'live');
        }
    } catch (error) {
        if (!stopped && version === roomVersion && !handleRoomAccessError(error)) {
            if (error.code === 'archive-unavailable') {
                lastSync = 0;
                showArchiveStatus(true);
                if (!loaded) $('empty').textContent = '正在重试读取历史记录...';
            } else {
                state('等待重连', 'problem');
                if (!loaded) $('empty').textContent = '暂时无法读取记录，正在重试...';
            }
        }
    } finally {
        refreshing = false;
        controls();
        if (!stopped && dirty && version !== roomVersion) refresh();
    }
}

function scheduleReconnect() {
    if (stopped || document.hidden || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(30000, reconnectDelay * 2);
}
async function connect() {
    if (stopped || document.hidden || socket || connecting || reconnectTimer || !window.gateAccess?.openLive) return;
    connecting = true;
    const version = roomVersion;
    try {
        const ws = await window.gateAccess.openLive(room.id === 'main' ? undefined : {
            room: room.id,
            device
        });
        if (stopped || version !== roomVersion) {
            ws.close();
            return;
        }
        socket = ws;
        ws.addEventListener('open', () => {
            if (stopped || socket !== ws) return;
            reconnectDelay = 2000;
            state('实时连接', 'live');
            if (!document.hidden) refresh();
        });
        ws.addEventListener('message', event => {
            if (!document.hidden && socket === ws && event.data === 'changed') refresh();
        });
        ws.addEventListener('close', event => {
            if (socket !== ws) return;
            socket = null;
            if (stopped) return;
            if (event.code === 4001 || event.code === 4003) {
                forgetRoom(room.id, event.code === 4003 ? '房间已删除' : '你已退出房间', event.code === 4003);
                return;
            }
            state('定时同步', 'problem');
            scheduleReconnect();
        });
    } catch {
        if (!stopped && version === roomVersion) {
            state('定时同步', 'problem');
            scheduleReconnect();
        }
    } finally {
        connecting = false;
        if (!stopped && version !== roomVersion) connect();
    }
}

function roomTitle(item) {
    return item.title === '私聊' ? defaultPrivateTitle : item.title;
}

function updateRoomListEdges(list) {
    const height = list.clientHeight;
    list.toggleAttribute('data-more-above', height > 0 && list.scrollTop > 1);
    list.toggleAttribute('data-more-below', height > 0 && list.scrollHeight - list.scrollTop - height > 1);
}

function onRoomListScroll(event) {
    updateRoomListEdges(event.currentTarget);
}

function highlightRoom() {
    for (const list of roomLists) {
        for (const button of list.children) {
            if (button.dataset.roomId === room.id) button.setAttribute('aria-current', 'true');
            else button.removeAttribute('aria-current');
        }
    }
}

function revealCurrentRoom(list) {
    if (list.clientHeight > 0)
        list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderRooms() {
    const items = [publicRoom, ...rooms.values()];
    for (const list of roomLists) {
        const scrollTop = list.scrollTop;
        list.replaceChildren(...items.map(item => {
            const title = roomTitle(item);
            const icon = $(item.id === 'main' ? 'publicChannelIcon' : 'privateChannelIcon');
            const button = el('button', 'channel');
            button.type = 'button';
            button.dataset.roomId = item.id;
            button.title = title;
            button.append(icon.content.cloneNode(true), el('span', 'channel-name', title));
            button.onclick = () => {
                try {
                    switchRoom(item);
                } catch (error) {
                    if ($('roomDialog').open) roomMessage(error.message, 'error');
                    else notice(error.message);
                }
            };
            return button;
        }));
        list.scrollTop = scrollTop;
        updateRoomListEdges(list);
    }
    highlightRoom();
}

function switchRoom(next, accessLost = false) {
    if (busy && !accessLost) throw Error('请等当前消息发送完成');
    if ($('roomDialog').open) $('roomDialog').close();
    if (room.id === next.id) return;
    if (!accessLost && (draft.value || pending)) drafts.set(room.id, {
        text: draft.value,
        pending
    });
    else drafts.delete(room.id);
    const saved = drafts.get(next.id);
    draft.value = saved?.text || '';
    pending = saved?.pending || null;
    room = next;
    roomVersion++;
    const previous = socket;
    socket = null;
    previous?.close();
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectDelay = 2000;
    messages.clear();
    cursor = 0;
    lastSync = 0;
    loaded = false;
    moreBefore = false;
    setRoomReadOnly(false);
    $('activeRoomTitle').textContent = roomTitle(room);
    $('roomManage').hidden = room.id === 'main';
    $('empty').textContent = '正在读取聊天记录...';
    notice('');
    state('正在连接', 'problem');
    render();
    highlightRoom();
    controls();
    onVisible();
}

function forgetRoom(id, message, deleted = false) {
    if (deleted) deletedRooms.add(id);
    roomListRequest++;
    const listed = rooms.delete(id);
    drafts.delete(id);
    if (room.id === id) {
        const feedback = deleted ? `房间「${roomTitle(room)}」已删除` : message;
        switchRoom(publicRoom, true);
        notice(feedback);
    }
    if (listed) renderRooms();
}

function handleRoomAccessError(error) {
    if (room.id === 'main') return false;
    if (error.code === 'room-deleted' || error.code === 'not-a-member') {
        forgetRoom(room.id, error.message, error.code === 'room-deleted');
        return true;
    }
    if (error.code === 'room-closed') setRoomReadOnly(true);
    return false;
}

async function loadRooms() {
    const request = ++roomListRequest;
    const data = await api({
        action: 'rooms',
        device
    });
    if (request !== roomListRequest) return;
    const listed = data.rooms.filter(item => !deletedRooms.has(item.id));
    if (rooms.size === listed.length && listed.every(item => rooms.get(item.id)?.title === item.title)) return;
    rooms.clear();
    for (const item of listed) rooms.set(item.id, item);
    renderRooms();
}

function roomMessage(text, kind = 'success') {
    const message = $('roomNotice');
    const feedback = $('roomFeedback');
    message.textContent = text;
    message.hidden = !text;
    feedback.dataset.kind = kind;
    feedback.hidden = !text && $('roomSeats').hidden;
}

function showRoomInfo(info) {
    const seats = $('roomSeats');
    const status = info.closed ? '房间已关闭' : info.inviteOpen ? '邀请有效' : '邀请已关闭';
    seats.textContent = `已加入 ${info.members} / ${info.capacity} 人 · ${status}`;
    seats.hidden = false;
    setRoomReadOnly(info.closed === true);
    $('roomCapacity').capacity.value = info.capacity;
    $('roomCapacity').hidden = !info.owner || info.closed;
    $('roomInviteActions').hidden = !info.owner || info.closed;
    $('ownerRoomActions').hidden = !info.owner;
    $('memberRoomActions').hidden = info.owner;
    $('closeRoom').hidden = info.closed;
    $('reopenRoom').hidden = !info.closed;
    $('closeInvite').disabled = !info.inviteOpen;
    if (!info.inviteOpen) {
        $('inviteCode').value = '';
        $('inviteResult').hidden = true;
    }
}

async function roomAction(action) {
    if (roomBusy || stopped || !device) return;
    roomBusy = true;
    const version = roomVersion;
    try {
        roomMessage('');
        await action();
    } catch (error) {
        if (!stopped && version === roomVersion) roomMessage(error.message, 'error');
    } finally {
        roomBusy = false;
    }
}

const roomConfirmations = {
    'leave-room': {
        title: '退出房间',
        button: '确认退出',
        text: title => `退出「${title}」后，房间将从你的列表移除`
    },
    'close-room': {
        title: '关闭房间',
        button: '确认关闭',
        text: title => `关闭「${title}」后，成员仍可查看历史，发言和邀请将停止，你可以重新启用房间`
    },
    'delete-room': {
        title: '删除房间',
        button: '确认删除',
        text: title => `删除「${title}」后，所有成员将失去访问权限，房间无法重新启用`
    }
};

function openRoomView(view) {
    if (stopped || roomBusy || !device) return;
    pendingRoomAction = null;
    const views = {
        list: 'roomPicker',
        create: 'createRoom',
        join: 'joinRoom',
        manage: 'roomSettings',
        confirm: 'roomConfirm'
    };
    for (const name of Object.keys(views)) $(views[name]).hidden = name !== view;
    $('roomDialogTitle').textContent = {
        list: '房间',
        create: '创建私聊',
        join: '加入房间',
        manage: '房间设置',
        confirm: '确认操作'
    } [view];
    $('roomSeats').hidden = true;
    roomMessage('');
    const dialog = $('roomDialog');
    if (!dialog.open) dialog.showModal();
    if (view === 'list') {
        revealCurrentRoom($('dialogRoomList'));
        void roomAction(loadRooms);
    }
    if (view === 'manage') {
        $('roomCapacity').hidden = $('roomInviteActions').hidden = true;
        $('ownerRoomActions').hidden = $('memberRoomActions').hidden = true;
        void roomAction(async () => {
            roomMessage('正在读取房间信息...', 'info');
            const id = room.id;
            try {
                const info = await roomRequest({ action: 'room-info' });
                if (room.id !== id || dialog.hidden || !dialog.open) return;
                showRoomInfo(info.room);
                roomMessage('');
            } catch (error) {
                if (room.id === id && handleRoomAccessError(error)) return;
                throw error;
            }
        });
    }
}

function confirmRoomAction(action) {
    if (stopped || roomBusy || room.id === 'main') return;
    openRoomView('confirm');
    pendingRoomAction = action;
    const confirmation = roomConfirmations[action];
    $('roomDialogTitle').textContent = confirmation.title;
    $('roomConfirmText').textContent = confirmation.text(roomTitle(room));
    $('confirmRoomAction').textContent = confirmation.button;
    $('confirmRoomAction').classList.toggle('room-danger', action === 'delete-room');
    $('cancelRoomAction').focus();
}

for (const button of document.querySelectorAll('[data-room-view]')) {
    button.addEventListener('click', () => openRoomView(button.dataset.roomView));
}
$('closeRoomDialog').onclick = () => $('roomDialog').close();
$('roomDialog').addEventListener('close', () => {
    pendingRoomAction = null;
    $('inviteCode').value = '';
    $('inviteResult').hidden = true;
});

$('leaveRoom').onclick = () => confirmRoomAction('leave-room');
$('closeRoom').onclick = () => confirmRoomAction('close-room');
$('deleteRoom').onclick = () => confirmRoomAction('delete-room');
$('cancelRoomAction').onclick = () => openRoomView('manage');
$('confirmRoomAction').onclick = () => {
    const action = pendingRoomAction;
    if (!action) return;
    const id = room.id;
    void roomAction(async () => {
        await roomRequest({ action });
        if (action === 'delete-room') forgetRoom(id, '房间已删除', true);
        else if (action === 'leave-room') forgetRoom(id, '你已退出房间');
        else if (room.id === id) {
            setRoomReadOnly(true);
            $('roomDialog').close();
        }
    });
};
$('reopenRoom').onclick = () => void roomAction(async () => {
    const id = room.id;
    const result = await roomRequest({ action: 'reopen-room' });
    if (room.id !== id) return;
    showRoomInfo(result.room);
    roomMessage('房间已启用，可以生成新的邀请口令');
});

function enterJoined(item) {
    roomListRequest++;
    rooms.set(item.id, item);
    renderRooms();
    switchRoom(item);
    revealCurrentRoom($('roomList'));
}

$('createRoom').onsubmit = event => {
    event.preventDefault();
    void roomAction(async () => {
        const form = event.target;
        const fields = new FormData(form);
        const title = String(fields.get('title')).trim() || defaultPrivateTitle;
        const capacity = Number(fields.get('capacity'));
        if (!creation || creation.title !== title || creation.capacity !== capacity)
            creation = {
                title,
                capacity,
                nonce: crypto.randomUUID()
            };
        const result = await api({
            action: 'create-room',
            device,
            ...creation
        });
        creation = undefined;
        form.reset();
        enterJoined(result.room);
    });
};
$('joinRoom').onsubmit = event => {
    event.preventDefault();
    void roomAction(async () => {
        const form = event.target;
        const result = await api({
            action: 'join-room',
            device,
            invite: form.invite.value.trim()
        });
        form.reset();
        enterJoined(result.room);
    });
};
$('roomCapacity').onsubmit = event => {
    event.preventDefault();
    void roomAction(async () => {
        const result = await roomRequest({
            action: 'room-settings',
            capacity: Number(event.target.capacity.value)
        });
        showRoomInfo(result.room);
        roomMessage('已保存人数上限');
    });
};
$('rotateInvite').onclick = () => void roomAction(async () => {
    const result = await roomRequest({
        action: 'rotate-invite'
    });
    showRoomInfo(result.room);
    $('inviteCode').value = result.invite;
    $('inviteResult').hidden = false;
});
$('closeInvite').onclick = () => void roomAction(async () => {
    showRoomInfo((await roomRequest({
        action: 'close-invite'
    })).room);
    roomMessage('本轮邀请已关闭');
});
$('copyInvite').onclick = async () => {
    const field = $('inviteCode');
    try {
        await navigator.clipboard.writeText(field.value);
        roomMessage('已复制邀请口令');
    } catch {
        field.select();
        roomMessage('已选中口令，可以手动复制', 'info');
    }
};

$('older').onclick = async () => {
    if (olderBusy || stopped) return;
    const version = roomVersion;
    olderBusy = true;
    $('older').disabled = true;
    try {
        const first = [...messages.keys()].reduce((a, b) => Math.min(a, b), Infinity);
        const data = await roomRequest({
            action: 'list',
            before: first
        });
        if (stopped || version !== roomVersion) return;
        for (const row of data.messages) messages.set(row.id, row);
        moreBefore = data.more;
        render('older');
        showArchiveStatus(data.archiveUnavailable === true);
    } catch (error) {
        if (!stopped && version === roomVersion) {
            if (error.code === 'archive-unavailable') showArchiveStatus(true);
            else if (!handleRoomAccessError(error)) notice('早期记录加载失败，可以重试');
        }
    } finally {
        olderBusy = false;
        if (!stopped) $('older').disabled = false;
    }
};
$('jump').onclick = snap;
stream.onscroll = () => {
    if (stream.scrollHeight - stream.scrollTop - stream.clientHeight < 52) $('jump').hidden = true;
};
draft.oninput = controls;
draft.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !matchMedia('(pointer:coarse)').matches) {
        e.preventDefault();
        if (!$('send').disabled) $('form').requestSubmit();
    }
};
if (matchMedia('(pointer:coarse)').matches) $('hint').textContent = '仅支持文字';
$('form').onsubmit = async e => {
    e.preventDefault();
    if (stopped || $('send').disabled) return;
    const version = roomVersion;
    const original = draft.value,
        content = original.trim();
    if (!pending || pending.content !== content) pending = {
        nonce: crypto.randomUUID(),
        content
    };
    busy = true;
    controls();
    notice('');
    try {
        const row = await roomRequest({
            action: 'send',
            device,
            ...pending
        });
        if (stopped || version !== roomVersion) return;
        messages.set(row.id, row);
        refresh();
        pending = null;
        if (draft.value === original) draft.value = '';
        render('bottom');
    } catch (error) {
        if (!stopped && version === roomVersion && !handleRoomAccessError(error)) {
            if (error.code === 'room-closed') notice('房间已关闭，草稿已保留');
            else notice((error.name === 'TypeError' || error.name === 'TimeoutError' ? '连接中断' : error.message) + '。文字已保留，可再次发送。');
        }
    } finally {
        busy = false;
        controls();
    }
};
async function start() {
    const storageKey = 'night-radio/device/' + location.pathname;
    device = hex(crypto.getRandomValues(new Uint8Array(32)));
    try {
        const saved = localStorage.getItem(storageKey);
        if (/^[a-f0-9]{64}$/.test(saved || '')) device = saved;
        else localStorage.setItem(storageKey, device);
    } catch {
        $('identityNote').textContent = '当前环境仅在本次打开时保留身份';
    }
    me = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(device))));
    if (stopped) return;
    $('myName').textContent = label(me);
    $('idline').prepend(avatar(me));
    if (!window.gateAccess) throw Error('Gate 授权尚未初始化');
    renderRooms();
    for (const list of roomLists) {
        roomListObserver.observe(list);
        list.addEventListener('scroll', onRoomListScroll, { passive: true });
    }
    void loadRooms().catch(() => {});
    onVisible();
    pollTimer = setInterval(() => {
        if (document.hidden || stopped) return;
        if (!liveReady() || Date.now() - lastSync >= 60000) refresh();
        connect();
    }, 5000);
    document.addEventListener('visibilitychange', onAvailabilityChanged);
    window.addEventListener('online', onAvailabilityChanged);
}
start().catch(() => {
    if (!stopped) {
        state('无法启动', 'problem');
        $('empty').textContent = '请从 Gate 验证后重新进入，并使用支持 Web Crypto 的现代浏览器。';
    }
});