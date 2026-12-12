import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    classifyTextInputKey,
    DEFAULT_INLINE_CAPABILITY,
    InlineTextBuffer,
    mapKeyEventToFcitx5,
    normalizeClientSideUI,
    normalizePreedit,
} from './fcitx5Protocol.js';

const FCITX5_BUS_NAME = 'org.fcitx.Fcitx5';
const FCITX5_IM_PATH = '/org/freedesktop/portal/inputmethod';
const FCITX5_IM_IFACE = 'org.fcitx.Fcitx.InputMethod1';
const FCITX5_IC_IFACE = 'org.fcitx.Fcitx.InputContext1';
const DBUS_TIMEOUT_MS = 1500;

function dbusCallAsync(dest, path, iface, method, params) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            dest,
            path,
            iface,
            method,
            params,
            null,
            Gio.DBusCallFlags.NONE,
            DBUS_TIMEOUT_MS,
            null,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (err) {
                    reject(err);
                }
            }
        );
    });
}

function hasSessionBusOwner(name) {
    return dbusCallAsync(
        'org.freedesktop.DBus',
        '/org/freedesktop/DBus',
        'org.freedesktop.DBus',
        'NameHasOwner',
        new GLib.Variant('(s)', [name])
    ).then(reply => Boolean(reply.deepUnpack()[0])).catch(err => {
        console.warn(`[pinshot] 查询 Session D-Bus 服务 ${name} 状态失败: ${err}`);
        return false;
    });
}

function isExpectedTeardownDbusError(err) {
    const msg = String(err ?? '');
    return msg.includes('UnknownObject') || msg.includes('ServiceUnknown') || msg.includes('NameHasNoOwner');
}

/**
 * 全程无窗口原位文本输入控制器：
 * - Fcitx5 在线时直连 Session D-Bus InputContext1，支持原位组词与无窗口候选词面板；
 * - 无 Fcitx5 或建连失败时自动回退至模态层内原生 St.Entry（直连 GNOME 内置 IBus 与剪贴板粘贴）。
 */
export class AnnotationTextInput {
    constructor(parentLayer, callbacks = {}) {
        this._parentLayer = parentLayer;
        this._callbacks = callbacks;
        this._active = false;
        this._mode = 'idle'; // 'idle' | 'fcitx5' | 'entry'
        this._sessionToken = 0;

        this._buffer = null;
        this._initialText = '';
        this._originRect = {x: 0, y: 0, width: 2, height: 24};
        this._cursorRect = {x: 0, y: 0, width: 2, height: 24};
        this._style = null;

        // Fcitx5 D-Bus 会话态
        this._icPath = null;
        this._signalSubId = 0;
        this._keyQueue = Promise.resolve();
        this._candidatePanel = null;
        this._candidateVisible = false;

        // IBus / 原生 St.Entry 回退态
        this._entry = null;
        this._entrySignalIds = [];
    }

    isActive() {
        return this._active;
    }

    get mode() {
        return this._mode;
    }

    containsActor(actor) {
        if (!actor) {
            return false;
        }
        if (this._candidatePanel && (actor === this._candidatePanel || this._candidatePanel.contains(actor))) {
            return true;
        }
        if (this._entry && (actor === this._entry || this._entry.contains(actor))) {
            return true;
        }
        return false;
    }

    /**
     * 在指定屏幕逻辑原点启动原位文字输入
     */
    start(initialText, style, originRect) {
        this._teardownSession();
        this._active = true;
        this._sessionToken += 1;
        const token = this._sessionToken;

        this._initialText = String(initialText ?? '');
        this._style = {...(style ?? {})};
        this._buffer = new InlineTextBuffer(this._initialText);
        const normalizedOrigin = {
            x: Math.round(originRect?.x ?? 0),
            y: Math.round(originRect?.y ?? 0),
            width: Math.max(2, Math.round(originRect?.width ?? 2)),
            height: Math.max(16, Math.round(originRect?.height ?? 24)),
        };
        this._originRect = {...normalizedOrigin};
        this._cursorRect = {...normalizedOrigin};

        this._mode = 'fcitx5';
        this._emitUpdate();
        this._initBackendAsync(token);
    }

    /** 实时同步文字颜色或字号变更（不中断当前输入会话） */
    updateStyle(patch) {
        if (!this._active || !patch) {
            return;
        }
        this._style = {...(this._style ?? {}), ...patch};
        if (this._mode === 'entry' && this._entry) {
            const fontSize = Math.max(12, Math.round(this._style.fontSize ?? 18));
            const color = this._style.color ?? '#ff3b30';
            this._entry.set_style(`font-size: ${fontSize}px; color: ${color};`);
        }
    }

    async _initBackendAsync(token) {
        const fcitxOnline = await hasSessionBusOwner(FCITX5_BUS_NAME);
        if (!this._isCurrentSession(token)) {
            return;
        }
        if (fcitxOnline) {
            const ok = await this._connectFcitx5Async(token);
            if (ok || !this._isCurrentSession(token)) {
                return;
            }
        }
        this._activateNativeEntry(token);
    }

    _isCurrentSession(token) {
        return this._active && this._sessionToken === token;
    }

    async _connectFcitx5Async(token) {
        try {
            const reply = await dbusCallAsync(
                FCITX5_BUS_NAME,
                FCITX5_IM_PATH,
                FCITX5_IM_IFACE,
                'CreateInputContext',
                new GLib.Variant('(a(ss))', [[['program', 'pinshot'], ['display', 'wayland:']]])
            );
            const [icPath] = reply.deepUnpack();
            if (!this._isCurrentSession(token)) {
                this._destroyRemoteIc(icPath);
                return false;
            }
            this._icPath = icPath;
            this._signalSubId = Gio.DBus.session.signal_subscribe(
                FCITX5_BUS_NAME,
                FCITX5_IC_IFACE,
                null,
                icPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, signalName, params) => {
                    if (!this._isCurrentSession(token)) {
                        return;
                    }
                    this._onFcitx5Signal(signalName, params);
                }
            );

            await dbusCallAsync(
                FCITX5_BUS_NAME,
                icPath,
                FCITX5_IC_IFACE,
                'SetCapability',
                new GLib.Variant('(t)', [DEFAULT_INLINE_CAPABILITY])
            );
            if (!this._isCurrentSession(token)) {
                return false;
            }
            await dbusCallAsync(FCITX5_BUS_NAME, icPath, FCITX5_IC_IFACE, 'FocusIn', null);
            if (!this._isCurrentSession(token)) {
                return false;
            }
            this._syncFcitx5CursorRect();
            return true;
        } catch (err) {
            console.warn(`[pinshot] 连接 Fcitx5 D-Bus 失败，回退至原生输入模式: ${err}`);
            if (this._isCurrentSession(token)) {
                this._cleanupFcitx5();
            }
            return false;
        }
    }

    _onFcitx5Signal(signalName, params) {
        const unpacked = params.deepUnpack();
        if (signalName === 'CommitString') {
            const committed = typeof unpacked[0] === 'string' ? unpacked[0] : '';
            if (committed) {
                this._buffer.commit(committed);
                this._emitUpdate();
            }
            return;
        }
        if (signalName === 'UpdateFormattedPreedit') {
            const preedit = normalizePreedit(unpacked[0], unpacked[1]);
            this._buffer.setPreedit(preedit.text, preedit.cursorChars);
            this._emitUpdate();
            return;
        }
        if (signalName === 'UpdateClientSideUI') {
            const ui = normalizeClientSideUI(...unpacked);
            this._buffer.setPreedit(ui.preedit.text, ui.preedit.cursorChars);
            this._renderCandidatePanel(ui);
            this._emitUpdate();
            return;
        }
        if (signalName === 'ForwardKey') {
            const [keyval, state, isRelease] = unpacked;
            if (!isRelease) {
                const unicode = Clutter.keysym_to_unicode(keyval);
                const unicodeChar = unicode > 0 ? String.fromCodePoint(unicode) : '';
                this._applyLocalKey({keyval, modifiers: state, unicodeChar});
            }
        }
    }

    _renderCandidatePanel(ui) {
        this._candidateVisible = Boolean(ui.visible && (ui.candidates.length > 0 || ui.auxUp || ui.auxDown));
        if (!this._candidateVisible) {
            this._destroyCandidatePanel();
            return;
        }
        if (!this._candidatePanel) {
            this._candidatePanel = new St.BoxLayout({
                name: 'pinshot-ime-candidate-panel',
                style_class: 'pinshot-ime-candidate-panel',
                orientation: Clutter.Orientation.VERTICAL,
                reactive: true,
            });
            this._candidatePanel.set_cursor_type(Clutter.CursorType.DEFAULT);
            this._parentLayer.add_child(this._candidatePanel);
        }
        this._candidatePanel.destroy_all_children();

        const headerText = [ui.auxUp, ui.preedit.text].filter(Boolean).join(' ');
        if (headerText) {
            this._candidatePanel.add_child(new St.Label({
                text: headerText,
                style_class: 'pinshot-ime-preedit-header',
            }));
        }

        if (ui.candidates.length > 0) {
            const listBox = new St.BoxLayout({
                style_class: 'pinshot-ime-candidate-list',
                orientation: ui.layoutHint === 1 ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            });
            for (const [index, candidate] of ui.candidates.entries()) {
                const button = new St.Button({
                    style_class: candidate.selected
                        ? 'pinshot-ime-candidate-item pinshot-ime-candidate-selected'
                        : 'pinshot-ime-candidate-item',
                    label: `${candidate.label}${candidate.text}`,
                    reactive: true,
                    track_hover: true,
                });
                button.connect('clicked', () => {
                    if (this._icPath) {
                        dbusCallAsync(
                            FCITX5_BUS_NAME,
                            this._icPath,
                            FCITX5_IC_IFACE,
                            'SelectCandidate',
                            new GLib.Variant('(i)', [index])
                        ).catch(err => console.warn(`[pinshot] Fcitx5 选择候选词失败: ${err}`));
                    }
                });
                listBox.add_child(button);
            }
            if (ui.hasPrev || ui.hasNext) {
                const pager = new St.BoxLayout({style_class: 'pinshot-ime-pager'});
                const prevBtn = new St.Button({
                    label: '‹',
                    style_class: 'pinshot-ime-pager-button',
                    reactive: ui.hasPrev,
                    can_focus: false,
                });
                prevBtn.set_opacity(ui.hasPrev ? 255 : 90);
                prevBtn.connect('clicked', () => {
                    if (this._icPath && ui.hasPrev) {
                        dbusCallAsync(FCITX5_BUS_NAME, this._icPath, FCITX5_IC_IFACE, 'PrevPage', null)
                            .catch(err => console.warn(`[pinshot] Fcitx5 上一页失败: ${err}`));
                    }
                });
                const nextBtn = new St.Button({
                    label: '›',
                    style_class: 'pinshot-ime-pager-button',
                    reactive: ui.hasNext,
                    can_focus: false,
                });
                nextBtn.set_opacity(ui.hasNext ? 255 : 90);
                nextBtn.connect('clicked', () => {
                    if (this._icPath && ui.hasNext) {
                        dbusCallAsync(FCITX5_BUS_NAME, this._icPath, FCITX5_IC_IFACE, 'NextPage', null)
                            .catch(err => console.warn(`[pinshot] Fcitx5 下一页失败: ${err}`));
                    }
                });
                pager.add_child(prevBtn);
                pager.add_child(nextBtn);
                listBox.add_child(pager);
            }
            this._candidatePanel.add_child(listBox);
        }

        if (ui.auxDown) {
            this._candidatePanel.add_child(new St.Label({
                text: ui.auxDown,
                style_class: 'pinshot-ime-aux-footer',
            }));
        }

        this._repositionCandidatePanel();
    }

    _repositionCandidatePanel() {
        if (!this._candidatePanel) {
            return;
        }
        const [parentX, parentY] = this._parentLayer.get_transformed_position();
        const anchor = this._cursorRect;
        const monitor = Main.layoutManager.monitors.find(m =>
            anchor.x >= m.x && anchor.x < m.x + m.width && anchor.y >= m.y && anchor.y < m.y + m.height
        ) ?? Main.layoutManager.primaryMonitor ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};

        const [, pw] = this._candidatePanel.get_preferred_width(-1);
        const [, ph] = this._candidatePanel.get_preferred_height(pw);
        const gap = 6;
        let x = anchor.x;
        let y = anchor.y + anchor.height + gap;
        if (y + ph > monitor.y + monitor.height - gap) {
            y = Math.max(monitor.y + gap, anchor.y - ph - gap);
        }
        x = Math.min(Math.max(monitor.x + gap, x), Math.max(monitor.x + gap, monitor.x + monitor.width - pw - gap));
        this._candidatePanel.set_position(Math.round(x - parentX), Math.round(y - parentY));
        this._parentLayer.set_child_above_sibling(this._candidatePanel, null);
    }

    _syncFcitx5CursorRect() {
        if (!this._icPath) {
            return;
        }
        const {x, y, width, height} = this._cursorRect;
        dbusCallAsync(
            FCITX5_BUS_NAME,
            this._icPath,
            FCITX5_IC_IFACE,
            'SetCursorRect',
            new GLib.Variant('(iiii)', [x, y, width, height])
        ).catch(err => console.warn(`[pinshot] 同步 Fcitx5 光标矩形失败: ${err}`));
    }

    _activateNativeEntry(token) {
        if (!this._isCurrentSession(token)) {
            return;
        }
        this._mode = 'entry';
        const [parentX, parentY] = this._parentLayer.get_transformed_position();
        const fontSize = Math.max(12, Math.round(this._style?.fontSize ?? 18));
        const color = this._style?.color ?? '#ff3b30';
        const entry = new St.Entry({
            name: 'pinshot-inline-text-entry',
            style_class: 'pinshot-inline-text-entry',
            text: this._buffer.text,
            can_focus: true,
            reactive: true,
            style: `font-size: ${fontSize}px; color: ${color};`,
        });
        entry.clutter_text.single_line_mode = false;
        entry.clutter_text.line_wrap = false;
        entry.clutter_text.activatable = false;
        // 始终锚定文本框左上角原点 _originRect，避免双击重编时偏移到旧文本末尾
        entry.set_position(
            Math.round(this._originRect.x - parentX),
            Math.round(this._originRect.y - parentY)
        );
        this._parentLayer.add_child(entry);
        this._entry = entry;

        const textChangedId = entry.clutter_text.connect('text-changed', () => {
            if (!this._isCurrentSession(token)) {
                return;
            }
            this._buffer = new InlineTextBuffer(entry.get_text());
            this._emitUpdate();
        });
        // 在 clutter_text 冒泡阶段处理 Esc / Ctrl+Enter，确保原生 IBus 组词态优先消费 Esc
        const keyPressId = entry.clutter_text.connect('key-press-event', (_actor, event) => {
            const key = event.get_key_symbol();
            const state = event.get_state();
            const hasCtrl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
            if (key === Clutter.KEY_Escape) {
                this.cancel();
                return Clutter.EVENT_STOP;
            }
            if (hasCtrl && (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter)) {
                this.commit();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._entrySignalIds = [textChangedId, keyPressId];
        entry.grab_key_focus();
        // 通知上层切换为 entry 独占渲染，立即关闭 Cairo 重影预览框
        this._emitUpdate();
    }

    /**
     * 更新光标所在的屏幕绝对逻辑矩形（仅更新 _cursorRect，不覆写 _originRect）
     */
    updateAnchor(rect) {
        if (!this._active || !rect) {
            return;
        }
        this._cursorRect = {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.max(2, Math.round(rect.width ?? 2)),
            height: Math.max(16, Math.round(rect.height ?? 24)),
        };
        if (this._mode === 'fcitx5') {
            this._syncFcitx5CursorRect();
            this._repositionCandidatePanel();
        }
    }

    /**
     * 处理来自模态层 captured-event 的键盘事件
     */
    handleKeyEvent(event) {
        if (!this._active) {
            return Clutter.EVENT_PROPAGATE;
        }
        if (this._mode === 'entry') {
            // 原生 St.Entry 期间全权放行给焦点输入控件与 IBus（绝不漏到画布快捷键）
            return Clutter.EVENT_PROPAGATE;
        }

        const type = event.type();
        if (type !== Clutter.EventType.KEY_PRESS && type !== Clutter.EventType.KEY_RELEASE) {
            return Clutter.EVENT_STOP;
        }
        const isRelease = type === Clutter.EventType.KEY_RELEASE;
        const keyval = event.get_key_symbol();
        const modifiers = event.get_state();
        const hardwareKeycode = event.get_key_code();
        const time = event.get_time();
        const unicode = Clutter.keysym_to_unicode(keyval);
        const unicodeChar = unicode > 0 ? String.fromCodePoint(unicode) : '';
        const token = this._sessionToken;

        if (!this._icPath) {
            if (!isRelease) {
                this._applyLocalKey({keyval, modifiers, unicodeChar});
            }
            return Clutter.EVENT_STOP;
        }

        const payload = mapKeyEventToFcitx5({
            keyval,
            hardwareKeycode,
            modifierState: modifiers,
            isRelease,
            time,
        });

        // 全部按键（含 Ctrl+Enter / Ctrl+V）统一串行入队，保序防止高速输入后提交丢字且不毒化队列
        this._keyQueue = this._keyQueue.then(async () => {
            if (!this._isCurrentSession(token) || !this._icPath) {
                return;
            }
            if (!isRelease && !this._buffer.hasPreedit && !this._candidateVisible) {
                const quick = classifyTextInputKey({keyval, modifiers, unicodeChar});
                if (quick.type === 'commit') {
                    this.commit();
                    return;
                }
                if (quick.type === 'paste') {
                    this._pasteClipboardText();
                    return;
                }
            }
            let handled = false;
            try {
                const reply = await dbusCallAsync(
                    FCITX5_BUS_NAME,
                    this._icPath,
                    FCITX5_IC_IFACE,
                    'ProcessKeyEvent',
                    new GLib.Variant('(uuubu)', [
                        payload.keyval,
                        payload.keycode,
                        payload.state,
                        payload.isRelease,
                        payload.time,
                    ])
                );
                handled = Boolean(reply.deepUnpack()[0]);
            } catch (err) {
                console.warn(`[pinshot] 转发按键至 Fcitx5 失败，改由本地缓冲区处理: ${err}`);
                handled = false;
            }
            if (!this._isCurrentSession(token) || handled || isRelease) {
                return;
            }
            this._applyLocalKey({keyval, modifiers, unicodeChar});
        }).catch(err => {
            console.warn(`[pinshot] 处理原位文字按键队列异常: ${err}`);
        });

        return Clutter.EVENT_STOP;
    }

    _applyLocalKey(info) {
        const action = classifyTextInputKey(info);
        switch (action.type) {
        case 'commit':
            this.commit();
            return;
        case 'cancel':
            this.cancel();
            return;
        case 'paste':
            this._pasteClipboardText();
            return;
        case 'newline':
            this._buffer.insertNewline();
            this._emitUpdate();
            return;
        case 'backspace':
            if (this._buffer.backspace()) {
                this._emitUpdate();
            }
            return;
        case 'delete':
            if (this._buffer.deleteForward()) {
                this._emitUpdate();
            }
            return;
        case 'left':
            this._buffer.moveLeft();
            this._emitUpdate();
            return;
        case 'right':
            this._buffer.moveRight();
            this._emitUpdate();
            return;
        case 'home':
            this._buffer.moveHome();
            this._emitUpdate();
            return;
        case 'end':
            this._buffer.moveEnd();
            this._emitUpdate();
            return;
        case 'insert':
            this._buffer.insert(action.text);
            this._emitUpdate();
            return;
        default:
            return;
        }
    }

    _pasteClipboardText() {
        const token = this._sessionToken;
        St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
            if (!this._isCurrentSession(token) || !text) {
                return;
            }
            this._buffer.paste(text);
            this._emitUpdate();
        });
    }

    _emitUpdate() {
        if (!this._active || !this._buffer) {
            return;
        }
        const snapshot = this._buffer.composedSnapshot();
        this._callbacks.onUpdate?.(snapshot, this._mode);
        if (this._mode === 'fcitx5') {
            const nextRect = this._callbacks.getCursorScreenRect?.(snapshot);
            if (nextRect) {
                this.updateAnchor(nextRect);
            }
        }
    }

    commit() {
        if (!this._active) {
            return;
        }
        const finalText = this._mode === 'entry' && this._entry
            ? this._entry.get_text()
            : (this._buffer?.text ?? '');
        this._teardownSession();
        this._callbacks.onCommit?.(finalText);
    }

    cancel() {
        if (!this._active) {
            return;
        }
        this._teardownSession();
        this._callbacks.onCancel?.();
    }

    _destroyRemoteIc(icPath) {
        if (!icPath) {
            return;
        }
        const swallowOrWarn = (step, err) => {
            if (!isExpectedTeardownDbusError(err)) {
                console.warn(`[pinshot] 清理 Fcitx5 InputContext(${step}) 失败: ${err}`);
            }
        };
        dbusCallAsync(FCITX5_BUS_NAME, icPath, FCITX5_IC_IFACE, 'Reset', null)
            .catch(err => swallowOrWarn('Reset', err))
            .finally(() => dbusCallAsync(FCITX5_BUS_NAME, icPath, FCITX5_IC_IFACE, 'FocusOut', null)
                .catch(err => swallowOrWarn('FocusOut', err)))
            .finally(() => dbusCallAsync(FCITX5_BUS_NAME, icPath, FCITX5_IC_IFACE, 'DestroyIC', null)
                .catch(err => swallowOrWarn('DestroyIC', err)));
    }

    _cleanupFcitx5() {
        if (this._signalSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._signalSubId);
            } catch (err) {
                console.warn(`[pinshot] 取消订阅 Fcitx5 信号失败: ${err}`);
            }
            this._signalSubId = 0;
        }
        if (this._icPath) {
            const path = this._icPath;
            this._icPath = null;
            this._destroyRemoteIc(path);
        }
        this._destroyCandidatePanel();
        this._candidateVisible = false;
    }

    _destroyCandidatePanel() {
        if (this._candidatePanel) {
            this._candidatePanel.destroy();
            this._candidatePanel = null;
        }
    }

    _cleanupEntry() {
        if (this._entry) {
            for (const id of this._entrySignalIds) {
                try {
                    this._entry.clutter_text.disconnect(id);
                } catch (err) {
                    console.warn(`[pinshot] 断开原位输入框信号失败: ${err}`);
                }
            }
            this._entrySignalIds = [];
            this._entry.destroy();
            this._entry = null;
        }
    }

    _teardownSession() {
        this._active = false;
        this._mode = 'idle';
        this._sessionToken += 1;
        this._keyQueue = Promise.resolve();
        this._cleanupFcitx5();
        this._cleanupEntry();
        this._buffer = null;
    }

    destroy() {
        this._teardownSession();
        this._parentLayer = null;
        this._callbacks = {};
    }
}
