import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {
    CAPTURE_OUTPUT_ACTIONS,
    LONGSHOT_OUTPUT_ACTIONS,
    parseSelectionShortcut,
    SELECTION_ACTIONS,
} from '../extensions/pinshot@dgxz99/selectionShortcuts.js';

test('region capture and longshot toolbars expose exact ordered actions with packaged SVGs', () => {
    const captureIds = CAPTURE_OUTPUT_ACTIONS.map(({id}) => id);
    const longshotIds = LONGSHOT_OUTPUT_ACTIONS.map(({id}) => id);
    assert.deepEqual(captureIds, ['pin', 'save', 'cancel', 'copy']);
    assert.deepEqual(longshotIds, ['edit', 'pin', 'save', 'cancel', 'copy']);
    assert.deepEqual(SELECTION_ACTIONS.map(({id}) => id), ['pin', 'copy']);
    const icons = new URL('../extensions/pinshot@dgxz99/icons/', import.meta.url);
    for (const id of [
        'scrollshot', 'scrollshot-vertical', 'scrollshot-horizontal', 'start', 'pinshot',
        'tool-rect', 'tool-ellipse', 'tool-arrow', 'tool-brush', 'tool-highlighter',
        'tool-mosaic', 'tool-text', 'tool-step', 'undo', 'redo', 'confirm',
        'style-rect-hollow', 'style-rect-filled', 'style-circle-hollow', 'style-circle-filled',
        'arrow-tapered', 'arrow-solid', 'arrow-line', 'arrow-dashed',
        'mosaic-pixel', 'mosaic-blur', 'mosaic-rect', 'mosaic-brush', 'color-eyedropper',
        ...longshotIds,
    ]) {
        assert.match(readFileSync(new URL(`${id}-symbolic.svg`, icons), 'utf8'), /<svg[^>]+viewBox=/);
    }
    assert.match(readFileSync(new URL('pinshot.svg', icons), 'utf8'), /<svg[^>]+viewBox=/);
});

test('understands defaults and Ctrl+T with GTK modifier aliases', () => {
    assert.deepEqual(parseSelectionShortcut('p'), {key: 'p', control: false, shift: false, label: 'P'});
    assert.deepEqual(parseSelectionShortcut('<Control>c'), {key: 'c', control: true, shift: false, label: 'Ctrl+C'});
    assert.deepEqual(parseSelectionShortcut('<Primary>T'), {key: 't', control: true, shift: false, label: 'Ctrl+T'});
});

test('normalizes modifier order and function key case for conflict checks', () => {
    const shortcut = {key: 'F12', control: true, shift: true, label: 'Ctrl+Shift+F12'};
    assert.deepEqual(parseSelectionShortcut('<Shift><Control>F12'), shortcut);
    assert.deepEqual(parseSelectionShortcut('<Ctrl><Shift>f12'), shortcut);
});

test('rejects reserved keys, unsupported accelerators, digit tool keys and disabled actions', () => {
    for (const accelerator of [
        '', 'Escape', 'Return', 'KP_Enter', '<Control>Return', '<Alt>t', '<Super>t', 'F13', 'ctrl+t',
        '1', '2', '3', '4', '5', '6', '7', '8',
    ]) {
        assert.equal(parseSelectionShortcut(accelerator), null, accelerator);
    }
});
