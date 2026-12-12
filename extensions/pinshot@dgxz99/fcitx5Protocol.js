/** Fcitx5 D-Bus 协议辅助与多行原位文本缓冲区（零 GNOME 运行时依赖） */

/** Fcitx5 64 位能力标志（严格对齐 fcitx-utils/capabilityflags.h） */
export const FCITX5_CAPABILITY = Object.freeze({
    PREEDIT: 1n << 1n,
    FORMATTED_PREEDIT: 1n << 4n,
    MULTILINE: 1n << 35n,
    CLIENT_SIDE_INPUT_PANEL: 1n << 39n,
});

/** 原位多行标注默认声明的 64 位安全整数能力掩码 */
export const DEFAULT_INLINE_CAPABILITY = Number(
    FCITX5_CAPABILITY.PREEDIT |
    FCITX5_CAPABILITY.FORMATTED_PREEDIT |
    FCITX5_CAPABILITY.MULTILINE |
    FCITX5_CAPABILITY.CLIENT_SIDE_INPUT_PANEL
);

const FCITX5_KEY_MODIFIER_MASK =
    (1 << 0) | // Shift
    (1 << 1) | // CapsLock
    (1 << 2) | // Ctrl
    (1 << 3) | // Alt (Mod1)
    (1 << 4) | // NumLock (Mod2)
    (1 << 5) | // Hyper (Mod3)
    (1 << 6) | // Super (Mod4)
    (1 << 7) | // Mod5
    (1 << 26) | // Super2
    (1 << 27) | // Hyper2
    (1 << 28); // Meta

/** 将 Clutter 按键事件归一化为 Fcitx5 ProcessKeyEvent 所需参数 */
export function mapKeyEventToFcitx5({keyval, hardwareKeycode, modifierState, isRelease = false, time = 0}) {
    let state = (modifierState >>> 0) & FCITX5_KEY_MODIFIER_MASK;
    if (state & (1 << 26)) {
        state |= 1 << 6;
    }
    if (state & (1 << 27)) {
        state |= 1 << 5;
    }
    return {
        keyval: (keyval >>> 0),
        keycode: Math.max(0, Number(hardwareKeycode) || 0) >>> 0,
        state: (state >>> 0),
        isRelease: Boolean(isRelease),
        time: (Number(time) || 0) >>> 0,
    };
}

function joinFormattedItems(items) {
    if (!Array.isArray(items)) {
        return '';
    }
    let out = '';
    for (const item of items) {
        if (Array.isArray(item) && typeof item[0] === 'string') {
            out += item[0];
        }
    }
    return out;
}

/** 将 UTF-8 字节偏移转换为 JS 字符串的 UTF-16 索引（跨 GJS 与 Node 通用） */
function utf8ByteOffsetToCharIndex(text, byteOffset) {
    if (!text || byteOffset <= 0) {
        return 0;
    }
    let bytes = 0;
    let index = 0;
    while (index < text.length) {
        const code = text.codePointAt(index);
        let stepBytes = 4;
        if (code <= 0x7f) {
            stepBytes = 1;
        } else if (code <= 0x7ff) {
            stepBytes = 2;
        } else if (code <= 0xffff) {
            stepBytes = 3;
        }
        const stepChars = code > 0xffff ? 2 : 1;
        if (bytes + stepBytes > byteOffset) {
            break;
        }
        bytes += stepBytes;
        index += stepChars;
    }
    return index;
}

/** 归一化 Fcitx5 UpdateFormattedPreedit 组词数据 */
export function normalizePreedit(items, cursorBytes = 0) {
    const text = joinFormattedItems(items);
    const clampedBytes = Math.max(0, Number(cursorBytes) || 0);
    return {
        text,
        cursorBytes: clampedBytes,
        cursorChars: utf8ByteOffsetToCharIndex(text, clampedBytes),
        visible: text.length > 0,
    };
}

/** 归一化 Fcitx5 UpdateClientSideUI 候选面板数据 */
export function normalizeClientSideUI(
    preeditItems,
    preeditCursor,
    auxUpItems,
    auxDownItems,
    candidateItems,
    candidateCursor = -1,
    layoutHint = 0,
    hasPrev = false,
    hasNext = false
) {
    const preedit = normalizePreedit(preeditItems, preeditCursor);
    const auxUp = joinFormattedItems(auxUpItems);
    const auxDown = joinFormattedItems(auxDownItems);
    const cursor = Number.isInteger(candidateCursor) ? candidateCursor : -1;
    const candidates = Array.isArray(candidateItems)
        ? candidateItems.map((entry, idx) => ({
            label: Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0] : '',
            text: Array.isArray(entry) && typeof entry[1] === 'string' ? entry[1] : '',
            selected: idx === cursor,
        }))
        : [];
    const visible = candidates.length > 0 || auxUp.length > 0 || auxDown.length > 0 || preedit.visible;
    return {
        preedit,
        auxUp,
        auxDown,
        candidates,
        candidateCursor: cursor,
        layoutHint: Number(layoutHint) || 0,
        hasPrev: Boolean(hasPrev),
        hasNext: Boolean(hasNext),
        visible,
    };
}

function prevCodePointBoundary(text, index) {
    if (index <= 0) {
        return 0;
    }
    const prev = index - 1;
    if (prev > 0) {
        const low = text.charCodeAt(prev);
        const high = text.charCodeAt(prev - 1);
        if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) {
            return prev - 1;
        }
    }
    return prev;
}

function nextCodePointBoundary(text, index) {
    if (index >= text.length) {
        return text.length;
    }
    const code = text.codePointAt(index);
    return index + (code > 0xffff ? 2 : 1);
}

/** 原位多行文字缓冲区（维护已落定文本、光标位置与 IME 组词态） */
export class InlineTextBuffer {
    constructor(initialText = '') {
        this._text = String(initialText ?? '').replace(/\r\n?/g, '\n');
        this._cursor = this._text.length;
        this._preedit = '';
        this._preeditCursor = 0;
    }

    get text() {
        return this._text;
    }

    get cursor() {
        return this._cursor;
    }

    get hasPreedit() {
        return this._preedit.length > 0;
    }

    insert(str) {
        if (!str) {
            return;
        }
        const normalized = String(str).replace(/\r\n?/g, '\n');
        this._text = this._text.slice(0, this._cursor) + normalized + this._text.slice(this._cursor);
        this._cursor += normalized.length;
    }

    paste(str) {
        this.clearPreedit();
        this.insert(str);
    }

    insertNewline() {
        this.insert('\n');
    }

    backspace() {
        if (this._cursor <= 0) {
            return false;
        }
        const start = prevCodePointBoundary(this._text, this._cursor);
        this._text = this._text.slice(0, start) + this._text.slice(this._cursor);
        this._cursor = start;
        return true;
    }

    deleteForward() {
        if (this._cursor >= this._text.length) {
            return false;
        }
        const end = nextCodePointBoundary(this._text, this._cursor);
        this._text = this._text.slice(0, this._cursor) + this._text.slice(end);
        return true;
    }

    moveLeft() {
        this._cursor = prevCodePointBoundary(this._text, this._cursor);
    }

    moveRight() {
        this._cursor = nextCodePointBoundary(this._text, this._cursor);
    }

    moveHome() {
        const lineStart = this._text.lastIndexOf('\n', Math.max(0, this._cursor - 1));
        this._cursor = lineStart < 0 ? 0 : lineStart + 1;
    }

    moveEnd() {
        const lineEnd = this._text.indexOf('\n', this._cursor);
        this._cursor = lineEnd < 0 ? this._text.length : lineEnd;
    }

    setPreedit(text, cursorChars = null) {
        this._preedit = String(text ?? '');
        const maxCursor = this._preedit.length;
        if (cursorChars === null || cursorChars === undefined) {
            this._preeditCursor = maxCursor;
        } else {
            this._preeditCursor = Math.min(Math.max(0, Number(cursorChars) || 0), maxCursor);
        }
    }

    clearPreedit() {
        this._preedit = '';
        this._preeditCursor = 0;
    }

    commit(str) {
        this.clearPreedit();
        this.insert(str);
    }

    composedSnapshot() {
        const before = this._text.slice(0, this._cursor);
        const after = this._text.slice(this._cursor);
        const preeditStart = before.length;
        const preeditEnd = preeditStart + this._preedit.length;
        return {
            text: before + this._preedit + after,
            preeditStart,
            preeditEnd,
            caretIndex: preeditStart + this._preeditCursor,
        };
    }
}

const KEY_RETURN = 0xff0d;
const KEY_KP_ENTER = 0xff8d;
const KEY_ESCAPE = 0xff1b;
const KEY_BACKSPACE = 0xff08;
const KEY_DELETE = 0xffff;
const KEY_LEFT = 0xff51;
const KEY_RIGHT = 0xff53;
const KEY_HOME = 0xff50;
const KEY_END = 0xff57;
const KEY_v = 0x0076;
const KEY_V = 0x0056;
const MOD_CTRL = 1 << 2;
const MOD_ALT = 1 << 3;
const MOD_SUPER = (1 << 6) | (1 << 26);

/** 分类文本编辑态中未被输入法消费的本地按键动作 */
export function classifyTextInputKey({keyval, modifiers = 0, unicodeChar = ''}) {
    const hasCtrl = Boolean(modifiers & MOD_CTRL);
    const hasAltOrSuper = Boolean(modifiers & (MOD_ALT | MOD_SUPER));

    if (keyval === KEY_ESCAPE) {
        return {type: 'cancel'};
    }
    if (keyval === KEY_RETURN || keyval === KEY_KP_ENTER) {
        return hasCtrl ? {type: 'commit'} : {type: 'newline'};
    }
    if (hasCtrl && !hasAltOrSuper && (keyval === KEY_v || keyval === KEY_V)) {
        return {type: 'paste'};
    }
    if (hasCtrl || hasAltOrSuper) {
        return {type: 'ignore'};
    }
    switch (keyval) {
    case KEY_BACKSPACE:
        return {type: 'backspace'};
    case KEY_DELETE:
        return {type: 'delete'};
    case KEY_LEFT:
        return {type: 'left'};
    case KEY_RIGHT:
        return {type: 'right'};
    case KEY_HOME:
        return {type: 'home'};
    case KEY_END:
        return {type: 'end'};
    default:
        break;
    }
    if (typeof unicodeChar === 'string' && unicodeChar.length > 0 && unicodeChar.codePointAt(0) >= 0x20) {
        return {type: 'insert', text: unicodeChar};
    }
    return {type: 'ignore'};
}
