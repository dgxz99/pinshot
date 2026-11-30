import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CANCEL_ACTION} from './actionIcons.js';
import {CANCELLED_REGION, RegionSelector} from './regionSelector.js';
import {clipRectToBounds, dedupeSnapTargets} from './selectionGeometry.js';
import {OUTPUT_ACTIONS, parseSelectionShortcut, SELECTION_ACTIONS} from './selectionShortcuts.js';

Gio._promisify(Gio.OutputStream.prototype, 'splice_async');

const GIF_ACTION = {id: 'gif', label: '录制 GIF'};
const LONGSHOT_ACTIONS = [
    {id: 'longshot', label: '纵向长截图', icon: 'scrollshot-vertical'},
    {id: 'longshot-horizontal', label: '横向长截图', icon: 'scrollshot-horizontal'},
];
const CANCELLED = [0, '', CANCELLED_REGION];
const CAPTURABLE_WINDOW_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
    Meta.WindowType.SPLASHSCREEN,
]);

/** 按真实 Z 轴从顶到底收集当前工作区可见窗口及显示器矩形，供截图悬停自动吸附 */
function collectWindowSnapTargets(stageWidth, stageHeight) {
    const bounds = {left: 0, top: 0, right: stageWidth, bottom: stageHeight};
    const candidates = [];

    const visibleWindows = [];
    for (const actor of global.get_window_actors()) {
        if (!actor.visible) {
            continue;
        }
        const win = actor.meta_window;
        if (!win || win.minimized || !win.showing_on_its_workspace()) {
            continue;
        }
        if (!CAPTURABLE_WINDOW_TYPES.has(win.get_window_type())) {
            continue;
        }
        visibleWindows.push(win);
    }

    // sort_windows_by_stacking 返回从底到顶的顺序，反转后即最顶层窗口优先命中
    const stacked = global.display.sort_windows_by_stacking(visibleWindows).reverse();
    for (const win of stacked) {
        const frame = win.get_frame_rect();
        const clipped = clipRectToBounds([frame.x, frame.y, frame.width, frame.height], bounds);
        if (clipped) {
            candidates.push(clipped);
        }
    }

    // 指针停在空白桌面或顶栏时自动回退吸附所在显示器整屏
    for (const monitor of Main.layoutManager.monitors) {
        const clipped = clipRectToBounds([monitor.x, monitor.y, monitor.width, monitor.height], bounds);
        if (clipped) {
            candidates.push(clipped);
        }
    }

    return dedupeSnapTargets(candidates);
}

/** 避免在系统截图或录屏已经打开时叠加 Pinshot 框选 */
export function nativeScreenshotActive() {
    const ui = Main.screenshotUI;
    return ui.visible || ui._openingCoroutineInProgress || ui.screencast_in_progress;
}

/** 用单张冻结画面框选并写入调用方的临时流，不接管 GNOME 原生截图 */
export class PinshotScreenshot {
    constructor(settings) {
        this._settings = settings;
        this._session = null;
    }

    get active() {
        return this._session !== null;
    }

    async capture(stream, owner, connection, defaultAction, {offeredActions = [], offerSave}) {
        const initial = SELECTION_ACTIONS.find(({id}) => id === defaultAction);
        if (!initial && defaultAction !== null) {
            throw new Error('无效的截图默认动作');
        }
        const longshotActions = LONGSHOT_ACTIONS.filter(({id}) => offeredActions.includes(id));
        const actions = [];
        if (longshotActions.length > 1) {
            actions.push({id: 'longshot-menu', label: '长截图', icon: 'scrollshot', choices: longshotActions});
        } else {
            actions.push(...longshotActions);
        }
        if (offeredActions.includes(GIF_ACTION.id)) {
            actions.push(GIF_ACTION);
        }
        if (initial) {
            for (const action of OUTPUT_ACTIONS) {
                if (action.id === 'save' && !offerSave) {
                    continue;
                }
                const shortcut = action.key ? parseSelectionShortcut(this._settings.get_strv(action.key)[0] ?? '') : null;
                actions.push({...action, shortcut});
            }
        } else {
            actions.push(CANCEL_ACTION, {id: 'confirm', label: '确认', icon: 'copy'});
        }
        if (this.active || nativeScreenshotActive()) {
            throw new Error('请先完成或取消当前截图');
        }
        if (Main.sessionMode.isLocked) {
            return CANCELLED;
        }
        const session = {selector: null, cancellable: new Gio.Cancellable()};
        this._session = session;
        try {
            session.watch = Gio.bus_watch_name_on_connection(connection, owner, Gio.BusNameWatcherFlags.NONE,
                null, () => this._cancel(session));
            session.monitorsChanged = Main.layoutManager.connect('monitors-changed', () => this._cancel(session));
            session.modeChanged = Main.sessionMode.connect('updated', () => {
                if (Main.sessionMode.isLocked) {
                    this._cancel(session);
                }
            });

            const [width, height] = global.stage.get_size();
            const snapTargets = collectWindowSnapTargets(width, height);
            const [content, scale] = await new Shell.Screenshot().screenshot_stage_to_content();
            if (session.cancellable.is_cancelled() || nativeScreenshotActive()) {
                return CANCELLED;
            }
            session.selector = new RegionSelector({x: 0, y: 0, width, height}, {
                name: 'pinshot-screenshot-selector', background: content, actions,
                defaultAction: defaultAction ?? 'confirm', snapTargets,
            });
            const selection = await session.selector.select();
            session.selector = null;
            if (!selection || session.cancellable.is_cancelled()) {
                return CANCELLED;
            }
            const {rect, action} = selection;
            if (action === GIF_ACTION.id || longshotActions.some(({id}) => id === action)) {
                return [0, action, rect];
            }
            await this._writeSelection(content.get_texture(), scale, rect, stream, session.cancellable);
            return session.cancellable.is_cancelled() ? CANCELLED : [scale, action, rect];
        } catch (error) {
            if (session.cancellable.is_cancelled()) {
                return CANCELLED;
            }
            throw error;
        } finally {
            this._cancel(session);
            if (session.watch) {
                Gio.bus_unwatch_name(session.watch);
            }
            if (session.monitorsChanged) {
                Main.layoutManager.disconnect(session.monitorsChanged);
            }
            if (session.modeChanged) {
                Main.sessionMode.disconnect(session.modeChanged);
            }
            this._session = null;
        }
    }

    /** 直接截取指针所在的当前显示器全屏，并播放短暂闪屏反馈 */
    async captureFullscreen(stream, owner, connection) {
        if (this.active || nativeScreenshotActive()) {
            throw new Error('请先完成或取消当前截图');
        }
        if (Main.sessionMode.isLocked) {
            return 0;
        }
        const monitor = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        if (!monitor) {
            throw new Error('无法定位当前显示器');
        }
        const session = {selector: null, cancellable: new Gio.Cancellable()};
        this._session = session;
        try {
            session.watch = Gio.bus_watch_name_on_connection(connection, owner, Gio.BusNameWatcherFlags.NONE,
                null, () => this._cancel(session));
            const [content, scale] = await new Shell.Screenshot().screenshot_stage_to_content();
            if (session.cancellable.is_cancelled() || nativeScreenshotActive()) {
                return 0;
            }
            const rect = [monitor.x, monitor.y, monitor.width, monitor.height];
            this._flashMonitor(monitor);
            await this._writeSelection(content.get_texture(), scale, rect, stream, session.cancellable);
            return session.cancellable.is_cancelled() ? 0 : scale;
        } catch (error) {
            if (session.cancellable.is_cancelled()) {
                return 0;
            }
            throw error;
        } finally {
            this._cancel(session);
            if (session.watch) {
                Gio.bus_unwatch_name(session.watch);
            }
            this._session = null;
        }
    }

    _flashMonitor(monitor) {
        const flash = new St.Widget({
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            reactive: false,
            style: 'background-color: white;',
            opacity: 110,
        });
        Main.layoutManager.uiGroup.add_child(flash);
        flash.ease({
            opacity: 0,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => flash.destroy(),
        });
    }

    /** Surface 与 stage 共用原点，裁剪边界向外取整并限制在纹理内 */
    async _writeSelection(texture, scale, [x, y, width, height], stream, cancellable) {
        const left = Math.max(0, Math.floor(x * scale));
        const top = Math.max(0, Math.floor(y * scale));
        const right = Math.min(texture.get_width(), Math.ceil((x + width) * scale));
        const bottom = Math.min(texture.get_height(), Math.ceil((y + height) * scale));
        if (right <= left || bottom <= top) {
            throw new Error('截图选区超出冻结画面');
        }
        const memory = Gio.MemoryOutputStream.new_resizable();
        try {
            await Shell.Screenshot.composite_to_stream(texture, left, top, right - left, bottom - top,
                scale, null, 0, 0, 1, memory);
        } finally {
            memory.close(null);
        }
        const input = Gio.MemoryInputStream.new_from_bytes(memory.steal_as_bytes());
        await stream.splice_async(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE, GLib.PRIORITY_DEFAULT, cancellable);
    }

    _cancel(session) {
        session.cancellable.cancel();
        session.selector?.close();
    }

    destroy() {
        if (this._session) {
            this._cancel(this._session);
        }
    }
}
