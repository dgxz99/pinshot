import test from 'node:test';
import assert from 'node:assert/strict';

import {
    classifyTextInputKey,
    DEFAULT_INLINE_CAPABILITY,
    FCITX5_CAPABILITY,
    InlineTextBuffer,
    mapKeyEventToFcitx5,
    normalizeClientSideUI,
    normalizePreedit,
} from '../extensions/pinshot@dgxz99/fcitx5Protocol.js';

test('Fcitx5 能力位常量精确编码 64 位 ClientSideInputPanel 与 Preedit 标志', () => {
    assert.equal(FCITX5_CAPABILITY.PREEDIT, 1n << 1n);
    assert.equal(FCITX5_CAPABILITY.FORMATTED_PREEDIT, 1n << 4n);
    assert.equal(FCITX5_CAPABILITY.MULTILINE, 1n << 35n);
    assert.equal(FCITX5_CAPABILITY.CLIENT_SIDE_INPUT_PANEL, 1n << 39n);
    assert.equal(
        BigInt(DEFAULT_INLINE_CAPABILITY),
        (1n << 1n) | (1n << 4n) | (1n << 35n) | (1n << 39n)
    );
    assert.equal(Number.isSafeInteger(DEFAULT_INLINE_CAPABILITY), true);
});

test('Clutter 按键事件准确映射为 Fcitx5 ProcessKeyEvent 参数', () => {
    // Clutter SHIFT=1<<0, CTRL=1<<2, ALT=1<<3, SUPER=1<<26, BUTTON1=1<<8（需滤除按钮位）
    const mapped = mapKeyEventToFcitx5({
        keyval: 0x006e,
        hardwareKeycode: 57,
        modifierState: (1 << 0) | (1 << 2) | (1 << 8) | (1 << 26),
        isRelease: false,
        time: 123456,
    });
    assert.deepEqual(mapped, {
        keyval: 0x006e,
        keycode: 57,
        state: (1 << 0) | (1 << 2) | (1 << 6) | (1 << 26),
        isRelease: false,
        time: 123456,
    });
});

test('Fcitx5 UpdateFormattedPreedit 与 UpdateClientSideUI 信号载荷归一化', () => {
    const preedit = normalizePreedit([['你', 0], ['hao', 1]], 3);
    assert.deepEqual(preedit, {
        text: '你hao',
        cursorBytes: 3,
        cursorChars: 1,
        visible: true,
    });

    const ui = normalizeClientSideUI(
        [['ni', 1], [' ', 0], ['hao', 1]],
        6,
        [['[拼音] ', 0]],
        [],
        [['1.', '你好'], ['2.', '拟好']],
        0,
        2,
        false,
        true
    );
    assert.deepEqual(ui, {
        preedit: {text: 'ni hao', cursorBytes: 6, cursorChars: 6, visible: true},
        auxUp: '[拼音] ',
        auxDown: '',
        candidates: [
            {label: '1.', text: '你好', selected: true},
            {label: '2.', text: '拟好', selected: false},
        ],
        candidateCursor: 0,
        layoutHint: 2,
        hasPrev: false,
        hasNext: true,
        visible: true,
    });

    const emptyUi = normalizeClientSideUI([], 0, [], [], [], -1, 0, false, false);
    assert.equal(emptyUi.visible, false);
    assert.equal(emptyUi.candidates.length, 0);
});

test('多行文本缓冲区支持中英文插入、退格、换行、粘贴与组词态拼接', () => {
    const buf = new InlineTextBuffer('你好');
    assert.equal(buf.text, '你好');
    assert.equal(buf.cursor, 2);

    buf.moveLeft();
    buf.insert('很');
    assert.equal(buf.text, '你很好');
    assert.equal(buf.cursor, 2);

    buf.backspace();
    assert.equal(buf.text, '你好');
    assert.equal(buf.cursor, 1);

    buf.moveEnd();
    buf.insertNewline();
    buf.paste('第一行\r\n第二行');
    assert.equal(buf.text, '你好\n第一行\n第二行');

    buf.setPreedit('shijie', 6);
    assert.deepEqual(buf.composedSnapshot(), {
        text: '你好\n第一行\n第二行shijie',
        preeditStart: 10,
        preeditEnd: 16,
        caretIndex: 16,
    });

    buf.commit('世界');
    assert.equal(buf.text, '你好\n第一行\n第二行世界');
    assert.equal(buf.composedSnapshot().preeditStart, buf.composedSnapshot().preeditEnd);

    buf.moveHome();
    buf.deleteForward();
    assert.equal(buf.text, '你好\n第一行\n二行世界');
});

test('文本输入态正确区分提交、取消、粘贴与普通正文按键（不泄漏字母/数字快捷键）', () => {
    const CTRL = 1 << 2;
    assert.deepEqual(classifyTextInputKey({keyval: 0xff0d, modifiers: CTRL, unicodeChar: '\r'}), {type: 'commit'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff0d, modifiers: 0, unicodeChar: '\r'}), {type: 'newline'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff1b, modifiers: 0, unicodeChar: ''}), {type: 'cancel'});
    assert.deepEqual(classifyTextInputKey({keyval: 0x0076, modifiers: CTRL, unicodeChar: 'v'}), {type: 'paste'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff08, modifiers: 0, unicodeChar: ''}), {type: 'backspace'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xffff, modifiers: 0, unicodeChar: ''}), {type: 'delete'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff51, modifiers: 0, unicodeChar: ''}), {type: 'left'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff53, modifiers: 0, unicodeChar: ''}), {type: 'right'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff50, modifiers: 0, unicodeChar: ''}), {type: 'home'});
    assert.deepEqual(classifyTextInputKey({keyval: 0xff57, modifiers: 0, unicodeChar: ''}), {type: 'end'});
    // 普通字母 p/e 与数字 1-8 均为正文字符插入，不外泄为画布动作
    assert.deepEqual(classifyTextInputKey({keyval: 0x0070, modifiers: 0, unicodeChar: 'p'}), {type: 'insert', text: 'p'});
    assert.deepEqual(classifyTextInputKey({keyval: 0x0033, modifiers: 0, unicodeChar: '3'}), {type: 'insert', text: '3'});
});
