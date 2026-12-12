import assert from 'node:assert/strict';
import test from 'node:test';

import {
    ANNOTATION_TOOLS,
    AnnotationEngine,
} from '../extensions/pinshot@dgxz99/annotationEngine.js';

test('支持 8 大主力标注工具绘制并按画布绝对逻辑坐标存储图元', () => {
    assert.deepEqual(
        ANNOTATION_TOOLS.map(t => t.id),
        ['rect', 'ellipse', 'arrow', 'brush', 'highlighter', 'mosaic', 'text', 'step']
    );

    const engine = new AnnotationEngine();

    // 1. 实心矩形
    engine.setTool('rect');
    engine.updateStyle({filled: true, color: '#3584e4', strokeWidth: 4});
    engine.pointerDown([100, 120]);
    engine.pointerMove([220, 180]);
    engine.pointerUp([220, 180]);

    // 2. 椭圆
    engine.setTool('ellipse');
    engine.pointerDown([300, 100]);
    engine.pointerMove([380, 160]);
    engine.pointerUp([380, 160]);

    // 3. 箭头
    engine.setTool('arrow');
    engine.pointerDown([50, 50]);
    engine.pointerMove([150, 90]);
    engine.pointerUp([150, 90]);

    // 4. 画笔 & 5. 荧光笔
    engine.setTool('brush');
    engine.pointerDown([10, 10]);
    engine.pointerMove([20, 15]);
    engine.pointerMove([30, 25]);
    engine.pointerUp([30, 25]);

    engine.setTool('highlighter');
    engine.pointerDown([40, 40]);
    engine.pointerMove([120, 40]);
    engine.pointerUp([120, 40]);

    // 6. 马赛克（矩形模糊 + 涂抹像素）
    engine.setTool('mosaic');
    engine.updateStyle({mosaicEffect: 'blur', mosaicShape: 'rect', mosaicSize: 12});
    engine.pointerDown([200, 200]);
    engine.pointerMove([280, 260]);
    engine.pointerUp([280, 260]);

    engine.updateStyle({mosaicEffect: 'pixel', mosaicShape: 'brush', mosaicSize: 10});
    engine.pointerDown([210, 300]);
    engine.pointerMove([260, 310]);
    engine.pointerUp([260, 310]);

    // 7. 文字
    engine.setTool('text');
    engine.beginText([400, 200]);
    engine.commitText('关键按钮');

    // 8. 序号自动递增 1, 2
    engine.setTool('step');
    engine.pointerDown([500, 100]);
    engine.pointerUp([500, 100]);
    engine.pointerDown([540, 140]);
    engine.pointerUp([540, 140]);

    const scene = engine.getRenderScene();
    assert.equal(scene.items.length, 10);
    assert.equal(scene.hasAnnotations, true);

    assert.equal(scene.items[0].type, 'rect');
    assert.equal(scene.items[0].filled, true);
    assert.deepEqual([scene.items[0].x, scene.items[0].y, scene.items[0].width, scene.items[0].height], [100, 120, 120, 60]);

    assert.equal(scene.items[1].type, 'ellipse');
    assert.equal(scene.items[2].type, 'arrow');
    assert.deepEqual([scene.items[2].x1, scene.items[2].y1, scene.items[2].x2, scene.items[2].y2], [50, 50, 150, 90]);

    assert.equal(scene.items[3].type, 'brush');
    assert.equal(scene.items[3].points.length, 3);
    assert.equal(scene.items[4].type, 'highlighter');

    assert.equal(scene.items[5].type, 'mosaic');
    assert.equal(scene.items[5].effect, 'blur');
    assert.equal(scene.items[5].shape, 'rect');
    assert.equal(scene.items[6].type, 'mosaic');
    assert.equal(scene.items[6].effect, 'pixel');
    assert.equal(scene.items[6].shape, 'brush');

    assert.equal(scene.items[7].type, 'text');
    assert.equal(scene.items[7].text, '关键按钮');
    assert.deepEqual([scene.items[7].x, scene.items[7].y], [400, 200]);

    assert.equal(scene.items[8].type, 'step');
    assert.equal(scene.items[8].number, 1);
    assert.equal(scene.items[9].type, 'step');
    assert.equal(scene.items[9].number, 2);
});

test('不可变撤销/重做栈同步回滚图元与序号计数器，且忽略极小误触拖拽', () => {
    const engine = new AnnotationEngine();
    assert.equal(engine.canUndo, false);
    assert.equal(engine.canRedo, false);

    // 极小 1px 误点矩形不应入栈
    engine.setTool('rect');
    engine.pointerDown([50, 50]);
    engine.pointerUp([51, 51]);
    assert.equal(engine.getRenderScene().items.length, 0);
    assert.equal(engine.canUndo, false);

    // 连续落 2 个序号
    engine.setTool('step');
    engine.pointerDown([100, 100]);
    engine.pointerUp([100, 100]);
    engine.pointerDown([160, 100]);
    engine.pointerUp([160, 100]);
    assert.equal(engine.canUndo, true);
    assert.deepEqual(engine.getRenderScene().items.map(i => i.number), [1, 2]);

    // 撤销第 2 个序号，再新落点应继续从 2 开始并清空重做栈
    assert.equal(engine.undo(), true);
    assert.equal(engine.canRedo, true);
    assert.deepEqual(engine.getRenderScene().items.map(i => i.number), [1]);

    assert.equal(engine.redo(), true);
    assert.deepEqual(engine.getRenderScene().items.map(i => i.number), [1, 2]);
    assert.equal(engine.canRedo, false);

    assert.equal(engine.undo(), true);
    engine.pointerDown([220, 100]);
    engine.pointerUp([220, 100]);
    assert.equal(engine.canRedo, false);
    assert.deepEqual(engine.getRenderScene().items.map(i => i.number), [1, 2]);
    assert.equal(engine.getRenderScene().items[1].x, 220);
});

test('样式偏好支持 JSON 持久化往返并在损坏输入时安全回退默认值', () => {
    const a = new AnnotationEngine();
    a.setTool('mosaic');
    a.updateStyle({
        color: '#34c759',
        highlighterColor: '#ff9500',
        strokeWidth: 6,
        fontSize: 28,
        mosaicSize: 16,
        filled: true,
        mosaicEffect: 'blur',
        mosaicShape: 'brush',
    });
    const raw = a.exportPreferences();

    const b = new AnnotationEngine();
    b.loadPreferences(raw);
    assert.equal(b.lastTool, 'mosaic');
    assert.equal(b.style.color, '#34c759');
    assert.equal(b.style.highlighterColor, '#ff9500');
    assert.equal(b.style.strokeWidth, 6);
    assert.equal(b.style.fontSize, 28);
    assert.equal(b.style.mosaicSize, 16);
    assert.equal(b.style.filled, true);
    assert.equal(b.style.mosaicEffect, 'blur');
    assert.equal(b.style.mosaicShape, 'brush');

    const c = new AnnotationEngine();
    c.loadPreferences('{broken json!!!');
    assert.equal(c.lastTool, 'arrow');
    assert.equal(c.style.color, '#ff3b30');
    c.loadPreferences(JSON.stringify({lastTool: 'unknown', strokeWidth: 999, mosaicEffect: 'invalid'}));
    assert.equal(c.lastTool, 'arrow');
    assert.equal(c.style.strokeWidth, 24);
    assert.equal(c.style.mosaicEffect, 'pixel');
});

test('支持点击命中已画图元进行整体拖动、实时修改样式与删除并可撤销', () => {
    const engine = new AnnotationEngine();
    engine.setTool('arrow');
    engine.pointerDown([100, 100]);
    engine.pointerMove([200, 100]);
    engine.pointerUp([200, 100]);
    const arrowId = engine.getRenderScene().items[0].id;

    // 取消激活工具后点击箭头中段命中并整体向右下拖动 (20, 30)
    engine.setTool(null);
    const down = engine.pointerDown([150, 100]);
    assert.equal(down.type, 'moving');
    assert.equal(engine.getRenderScene().selectedId, arrowId);
    engine.pointerMove([170, 130]);
    engine.pointerUp([170, 130]);
    assert.deepEqual(
        [engine.getRenderScene().items[0].x1, engine.getRenderScene().items[0].y1,
            engine.getRenderScene().items[0].x2, engine.getRenderScene().items[0].y2],
        [120, 130, 220, 130]
    );

    // 修改颜色与线宽实时同步到已选中图元，且支持撤销
    engine.updateStyle({color: '#3584e4', strokeWidth: 7});
    assert.equal(engine.getRenderScene().items[0].color, '#3584e4');
    assert.equal(engine.getRenderScene().items[0].strokeWidth, 7);

    // 删除选中图元并撤销恢复
    assert.equal(engine.deleteSelected(), true);
    assert.equal(engine.getRenderScene().items.length, 0);
    assert.equal(engine.undo(), true);
    assert.equal(engine.getRenderScene().items.length, 1);
    assert.equal(engine.getRenderScene().items[0].color, '#3584e4');
});

test('支持矩形/箭头/矩形马赛克角点与端点手柄缩放，以及双击文字图元重编与取消还原', () => {
    const engine = new AnnotationEngine();

    // 画矩形并选中，拖右下角手柄扩大
    engine.setTool('rect');
    engine.pointerDown([100, 100]);
    engine.pointerMove([200, 150]);
    engine.pointerUp([200, 150]);

    engine.setTool(null);
    engine.pointerDown([100, 120]);
    engine.pointerUp([100, 120]);
    assert.equal(engine.getRenderScene().selectionHandles.length, 4);

    // 命中右下角 (200, 150) 手柄拖至 (260, 210)
    const resizeRect = engine.pointerDown([200, 150]);
    assert.equal(resizeRect.type, 'resizing');
    engine.pointerMove([260, 210]);
    engine.pointerUp([260, 210]);
    assert.deepEqual(
        [engine.getRenderScene().items[0].x, engine.getRenderScene().items[0].y,
            engine.getRenderScene().items[0].width, engine.getRenderScene().items[0].height],
        [100, 100, 160, 110]
    );

    // 画箭头，选中后拖尖端句柄改指向
    engine.setTool('arrow');
    engine.pointerDown([10, 10]);
    engine.pointerMove([60, 10]);
    engine.pointerUp([60, 10]);

    engine.setTool(null);
    engine.pointerDown([35, 10]);
    engine.pointerUp([35, 10]);
    assert.equal(engine.getRenderScene().selectionHandles.length, 2);
    assert.equal(engine.pointerDown([60, 10]).type, 'resizing');
    engine.pointerMove([90, 50]);
    engine.pointerUp([90, 50]);
    assert.deepEqual(
        [engine.getRenderScene().items[1].x1, engine.getRenderScene().items[1].y1,
            engine.getRenderScene().items[1].x2, engine.getRenderScene().items[1].y2],
        [10, 10, 90, 50]
    );

    // 落定文字，双击重编 -> 取消保持原样 -> 再双击修改提交
    engine.setTool('text');
    engine.beginText([300, 200]);
    engine.commitText('旧文案');
    engine.setTool(null);

    const dbl1 = engine.doubleClick([310, 210]);
    assert.equal(dbl1.type, 'editing-text');
    assert.equal(dbl1.initialText, '旧文案');
    engine.cancelText();
    assert.equal(engine.getRenderScene().items[2].text, '旧文案');

    const dbl2 = engine.doubleClick([310, 210]);
    assert.equal(dbl2.type, 'editing-text');
    engine.commitText('新文案');
    assert.equal(engine.getRenderScene().items[2].text, '新文案');
    assert.equal(engine.undo(), true);
    assert.equal(engine.getRenderScene().items[2].text, '旧文案');
});

test('支持数字键 1-8 切换工具、通用编辑快捷键与滚轮实时调参', () => {
    const engine = new AnnotationEngine();

    // 按 '3' 激活箭头，再按 '3' 退出回到空工具态
    assert.deepEqual(engine.handleKey({key: '3', control: false, shift: false}), {type: 'tool-changed', tool: 'arrow'});
    assert.equal(engine.activeTool, 'arrow');
    assert.deepEqual(engine.handleKey({key: '3', control: false, shift: false}), {type: 'tool-changed', tool: null});
    assert.equal(engine.activeTool, null);

    // 字母 'p' 不被标注引擎拦截，保留给上层框选动作快捷键
    assert.deepEqual(engine.handleKey({key: 'p', control: false, shift: false}), {type: 'unhandled'});

    // 激活箭头后滚轮调线宽（仅改变箭头自身线宽，不影响矩形/椭圆/画笔）
    engine.setTool('arrow');
    const baseStroke = engine.style.arrowStrokeWidth;
    assert.equal(engine.adjustSizeByWheel(1), true);
    assert.equal(engine.style.arrowStrokeWidth, baseStroke + 1);
    assert.equal(engine.style.rectStrokeWidth, 3);
    assert.equal(engine.adjustSizeByWheel(-1), true);
    assert.equal(engine.style.arrowStrokeWidth, baseStroke);

    // 激活文字后滚轮调字号
    engine.setTool('text');
    const baseFont = engine.style.fontSize;
    assert.equal(engine.adjustSizeByWheel(1), true);
    assert.equal(engine.style.fontSize, baseFont + 2);

    // 激活马赛克后滚轮调马赛克粒度
    engine.setTool('mosaic');
    const baseMosaic = engine.style.mosaicSize;
    assert.equal(engine.adjustSizeByWheel(1), true);
    assert.equal(engine.style.mosaicSize, baseMosaic + 2);

    // 画一笔后测试 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y / Delete
    engine.setTool('rect');
    engine.pointerDown([10, 10]);
    engine.pointerMove([80, 60]);
    engine.pointerUp([80, 60]);
    assert.equal(engine.getRenderScene().items.length, 1);

    assert.deepEqual(engine.handleKey({key: 'z', control: true, shift: false}), {type: 'undo'});
    assert.equal(engine.getRenderScene().items.length, 0);
    assert.deepEqual(engine.handleKey({key: 'z', control: true, shift: true}), {type: 'redo'});
    assert.equal(engine.getRenderScene().items.length, 1);
    assert.deepEqual(engine.handleKey({key: 'z', control: true, shift: false}), {type: 'undo'});
    assert.deepEqual(engine.handleKey({key: 'y', control: true, shift: false}), {type: 'redo'});
    assert.equal(engine.getRenderScene().items.length, 1);

    engine.setTool(null);
    engine.pointerDown([10, 30]);
    engine.pointerUp([10, 30]);
    assert.deepEqual(engine.handleKey({key: 'Delete', control: false, shift: false}), {type: 'deleted'});
    assert.equal(engine.getRenderScene().items.length, 0);
});

test('Esc 与右键严格执行分级防误触取消机制', () => {
    const engine = new AnnotationEngine();

    // 1. 无标注且未激活工具：Esc 与右键均一步退出
    assert.deepEqual(engine.handleEscape(), {type: 'cancel-session'});
    assert.deepEqual(engine.handleSecondaryClick(), {type: 'cancel-session'});

    // 2. 绘制中按 Esc：先取消当前这一笔
    engine.setTool('rect');
    engine.pointerDown([20, 20]);
    engine.pointerMove([80, 80]);
    assert.deepEqual(engine.handleEscape(), {type: 'consumed', stage: 'cancel-draft'});
    assert.equal(engine.getRenderScene().draft, null);
    assert.equal(engine.activeTool, 'rect');

    // 3. 画完一笔并处于工具激活态：
    engine.pointerDown([20, 20]);
    engine.pointerMove([100, 80]);
    engine.pointerUp([100, 80]);
    // 首次 Esc 退出工具
    assert.deepEqual(engine.handleEscape(), {type: 'consumed', stage: 'exit-tool'});
    assert.equal(engine.activeTool, null);
    // 再次 Esc 提示二次确认放弃标注
    assert.deepEqual(engine.handleEscape(), {type: 'warn-discard'});
    // 第三次 Esc 确认放弃整个会话
    assert.deepEqual(engine.handleEscape(), {type: 'cancel-session'});

    // 4. 激活工具或选中图元时点右键：只回退状态不丢失已画标注
    engine.setTool('arrow');
    assert.deepEqual(engine.handleSecondaryClick(), {type: 'consumed', stage: 'exit-tool'});
    assert.equal(engine.activeTool, null);
    assert.equal(engine.getRenderScene().items.length, 1);
    // 退回空工具但有标注时，右键首次也走防误触提示，不直接销毁
    assert.deepEqual(engine.handleSecondaryClick(), {type: 'warn-discard'});
    assert.deepEqual(engine.handleSecondaryClick(), {type: 'cancel-session'});
});

test('窄长椭圆精准内外环命中且实心/马赛克上方允许叠加新标注，滚轮按选中图元自身尺寸调参', () => {
    const engine = new AnnotationEngine();

    // 窄长椭圆 (100..120, 100..300)：距底边外 50px 不应误命中
    engine.setTool('ellipse');
    engine.pointerDown([100, 100]);
    engine.pointerMove([120, 300]);
    engine.pointerUp([120, 300]);

    engine.setTool(null);
    assert.equal(engine.pointerDown([110, 350]).type, 'noop');
    // 命中椭圆边缘并拖动右下角手柄缩放
    assert.equal(engine.pointerDown([120, 200]).type, 'moving');
    engine.pointerUp([120, 200]);
    assert.equal(engine.pointerDown([120, 300]).type, 'resizing');
    engine.pointerMove([160, 340]);
    engine.pointerUp([160, 340]);
    assert.equal(engine.getRenderScene().items[0].width, 60);

    // 实心矩形与矩形马赛克：在激活箭头工具时上方可直接叠加新箭头不被底层抢走
    engine.setTool('mosaic');
    engine.updateStyle({mosaicShape: 'rect', mosaicEffect: 'pixel'});
    engine.pointerDown([200, 200]);
    engine.pointerMove([320, 280]);
    engine.pointerUp([320, 280]);

    engine.setTool('arrow');
    engine.updateStyle({strokeWidth: 3});
    assert.equal(engine.pointerDown([240, 240]).type, 'drawing');
    engine.pointerMove([300, 240]);
    engine.pointerUp([300, 240]);
    assert.equal(engine.getRenderScene().items.length, 3);
    assert.equal(engine.getRenderScene().items[2].type, 'arrow');

    // 全局线宽推到上限 24 后，选中线宽为 3 的旧箭头按滚轮增大应从 3 -> 4 而非跳成 24
    engine.updateStyle({strokeWidth: 24});
    engine.setTool(null);
    engine.pointerDown([270, 240]);
    engine.pointerUp([270, 240]);
    assert.equal(engine.adjustSizeByWheel(1), true);
    assert.equal(engine.getRenderScene().items[2].strokeWidth, 4);

    // 空工具态选中矩形马赛克并拖角点缩放
    engine.pointerDown([220, 220]);
    engine.pointerUp([220, 220]);
    assert.equal(engine.pointerDown([320, 280]).type, 'resizing');
    engine.pointerMove([360, 300]);
    engine.pointerUp([360, 300]);
    assert.equal(engine.getRenderScene().items[1].width, 160);

    // 文字编辑态支持实时改色改字号并生效到最终落定图元
    engine.setTool('text');
    engine.beginText([40, 40]);
    engine.updateStyle({color: '#34c759', fontSize: 30});
    engine.commitText('高亮说明');
    const textItem = engine.getRenderScene().items[3];
    assert.equal(textItem.color, '#34c759');
    assert.equal(textItem.fontSize, 30);
});

test('支持序号空心/实心、椭圆空心/实心、箭头四样式与最近自定义色持久化', () => {
    const engine = new AnnotationEngine();

    // 默认箭头样式为细尾锥形，默认序号为实心、椭圆为空心
    assert.equal(engine.style.arrowStyle, 'tapered');
    assert.equal(engine.style.stepFilled, true);
    assert.equal(engine.style.filled, false);

    // 1. 序号支持实心/空心分别绘制，且选中后可切换并撤销
    engine.setTool('step');
    engine.pointerDown([40, 40]);
    engine.updateStyle({stepFilled: false});
    engine.pointerDown([90, 40]);
    let items = engine.getRenderScene().items;
    assert.equal(items[0].filled, true);
    assert.equal(items[1].filled, false);

    engine.setTool(null);
    engine.pointerDown([40, 40]);
    engine.pointerUp([40, 40]);
    engine.updateStyle({stepFilled: false});
    assert.equal(engine.getRenderScene().items[0].filled, false);
    assert.equal(engine.undo(), true);
    assert.equal(engine.getRenderScene().items[0].filled, true);

    // 2. 箭头支持 tapered / solid / line / dashed，选中可实时切换
    engine.setTool('arrow');
    engine.updateStyle({arrowStyle: 'dashed'});
    engine.pointerDown([10, 120]);
    engine.pointerMove([110, 120]);
    engine.pointerUp([110, 120]);
    const arrowIdx = engine.getRenderScene().items.length - 1;
    assert.equal(engine.getRenderScene().items[arrowIdx].arrowStyle, 'dashed');

    engine.setTool(null);
    engine.pointerDown([60, 120]);
    engine.pointerUp([60, 120]);
    engine.updateStyle({arrowStyle: 'line'});
    assert.equal(engine.getRenderScene().items[arrowIdx].arrowStyle, 'line');

    // 3. 椭圆支持实心命中内部，且在激活绘图工具时不抢占上方新标注
    engine.setTool('ellipse');
    engine.updateStyle({filled: true});
    engine.pointerDown([200, 100]);
    engine.pointerMove([300, 180]);
    engine.pointerUp([300, 180]);
    const ellipseIdx = engine.getRenderScene().items.length - 1;
    assert.equal(engine.getRenderScene().items[ellipseIdx].filled, true);

    engine.setTool(null);
    assert.equal(engine.pointerDown([250, 140]).type, 'moving');
    engine.pointerUp([250, 140]);
    engine.updateStyle({filled: false});
    assert.equal(engine.getRenderScene().items[ellipseIdx].filled, false);

    // 4. 非预设自定义色进入 recentColors，且整套扩展偏好可完整持久化还原
    engine.updateStyle({color: '#00c7be', arrowStyle: 'solid', stepFilled: false});
    engine.updateStyle({color: '#ff2d55'});
    const raw = engine.exportPreferences();
    const restored = new AnnotationEngine();
    restored.loadPreferences(raw);
    assert.equal(restored.style.color, '#ff2d55');
    assert.equal(restored.style.arrowStyle, 'solid');
    assert.equal(restored.style.stepFilled, false);
    assert.deepEqual(restored.style.recentColors, ['#ff2d55', '#00c7be']);

    // 非法 arrowStyle 容错回退
    const fallback = new AnnotationEngine();
    fallback.loadPreferences(JSON.stringify({arrowStyle: 'bogus', recentColors: ['#123', 'invalid', '#ff3b30']}));
    assert.equal(fallback.style.arrowStyle, 'tapered');
    assert.deepEqual(fallback.style.recentColors, ['#112233']);
});

test('矩形/椭圆/箭头/画笔各自维护独立线宽并支持旧版 strokeWidth 兼容迁移', () => {
    const engine = new AnnotationEngine();

    // 分别调整矩形、椭圆、箭头、画笔线宽，互不串扰
    engine.setTool('rect');
    engine.adjustSizeByWheel(1);
    engine.adjustSizeByWheel(1); // 3 -> 5
    engine.setTool('arrow');
    engine.adjustSizeByWheel(1); // 3 -> 4
    engine.setTool('brush');
    engine.updateStyle({brushStrokeWidth: 9});
    engine.setTool('ellipse');
    engine.updateStyle({ellipseStrokeWidth: 2});

    assert.equal(engine.style.rectStrokeWidth, 5);
    assert.equal(engine.style.arrowStrokeWidth, 4);
    assert.equal(engine.style.brushStrokeWidth, 9);
    assert.equal(engine.style.ellipseStrokeWidth, 2);

    // 实际绘制时各图元读取各自独立线宽
    engine.setTool('rect');
    engine.pointerDown([10, 10]);
    engine.pointerMove([80, 60]);
    engine.pointerUp([80, 60]);
    engine.setTool('arrow');
    engine.pointerDown([10, 100]);
    engine.pointerMove([90, 100]);
    engine.pointerUp([90, 100]);
    engine.setTool('brush');
    engine.pointerDown([10, 140]);
    engine.pointerMove([60, 140]);
    engine.pointerUp([60, 140]);
    engine.setTool('ellipse');
    engine.pointerDown([120, 10]);
    engine.pointerMove([180, 60]);
    engine.pointerUp([180, 60]);

    const items = engine.getRenderScene().items;
    assert.equal(items[0].strokeWidth, 5);
    assert.equal(items[1].strokeWidth, 4);
    assert.equal(items[2].strokeWidth, 9);
    assert.equal(items[3].strokeWidth, 2);

    // 独立线宽完整往返持久化
    const restored = new AnnotationEngine();
    restored.loadPreferences(engine.exportPreferences());
    assert.equal(restored.style.rectStrokeWidth, 5);
    assert.equal(restored.style.arrowStrokeWidth, 4);
    assert.equal(restored.style.brushStrokeWidth, 9);
    assert.equal(restored.style.ellipseStrokeWidth, 2);

    // 旧版仅含 strokeWidth 的偏好可自动迁移初始化四工具线宽
    const migrated = new AnnotationEngine();
    migrated.loadPreferences(JSON.stringify({strokeWidth: 7}));
    assert.equal(migrated.style.rectStrokeWidth, 7);
    assert.equal(migrated.style.ellipseStrokeWidth, 7);
    assert.equal(migrated.style.arrowStrokeWidth, 7);
    assert.equal(migrated.style.brushStrokeWidth, 7);
});

test('getCursorHint 在悬停图元、四角手柄、箭头端点与拖拽态下准确返回对应指针提示', () => {
    const engine = new AnnotationEngine();

    // 画矩形与箭头
    engine.setTool('rect');
    engine.pointerDown([100, 100]);
    engine.pointerMove([200, 160]);
    engine.pointerUp([200, 160]);

    engine.setTool('arrow');
    engine.pointerDown([300, 100]);
    engine.pointerMove([400, 100]);
    engine.pointerUp([400, 100]);

    // 空白区域无提示，悬停矩形边框返回 move-item
    assert.equal(engine.getCursorHint([20, 20]), null);
    assert.equal(engine.getCursorHint([100, 130]), 'move-item');

    // 选中矩形后悬停四个角点返回对应 resize-* 提示，拖拽中保持对应状态
    engine.setTool(null);
    engine.pointerDown([100, 130]);
    assert.equal(engine.getCursorHint([100, 130]), 'moving-item');
    engine.pointerUp([100, 130]);

    assert.equal(engine.getCursorHint([100, 100]), 'resize-nw');
    assert.equal(engine.getCursorHint([200, 100]), 'resize-ne');
    assert.equal(engine.getCursorHint([100, 160]), 'resize-sw');
    assert.equal(engine.getCursorHint([200, 160]), 'resize-se');

    engine.pointerDown([200, 160]);
    assert.equal(engine.getCursorHint([210, 170]), 'resize-se');
    engine.pointerUp([210, 170]);

    // 选中箭头后悬停起止端点返回 resize-endpoint，拖拽中返回 resizing-endpoint
    engine.pointerDown([350, 100]);
    engine.pointerUp([350, 100]);
    assert.equal(engine.getCursorHint([300, 100]), 'resize-endpoint');
    assert.equal(engine.getCursorHint([400, 100]), 'resize-endpoint');
    assert.equal(engine.getCursorHint([350, 100]), 'move-item');

    engine.pointerDown([400, 100]);
    assert.equal(engine.getCursorHint([420, 120]), 'resizing-endpoint');
    engine.pointerUp([420, 120]);
});

test('双击重编文字期间改色/改字号在 Esc 取消时不污染原图元，确认时以单步撤销生效', () => {
    const engine = new AnnotationEngine();
    engine.setTool('text');
    engine.updateStyle({color: '#ff3b30', fontSize: 18});
    engine.beginText([50, 50]);
    engine.commitText('标题');
    engine.setTool(null);

    // 1. 双击重编期间改色与字号，按取消后原图元与撤销栈保持不变
    assert.equal(engine.doubleClick([60, 60]).type, 'editing-text');
    engine.updateStyle({color: '#34c759', fontSize: 32});
    assert.equal(engine.getRenderScene().textEditing.color, '#34c759');
    assert.equal(engine.getRenderScene().textEditing.fontSize, 32);
    assert.equal(engine.getRenderScene().items[0].color, '#ff3b30');
    assert.equal(engine.getRenderScene().items[0].fontSize, 18);
    assert.equal(engine.cancelText(), true);
    assert.equal(engine.getRenderScene().items[0].color, '#ff3b30');
    assert.equal(engine.getRenderScene().items[0].fontSize, 18);

    // 2. 再次双击仅改色/改字号不改正文并提交：应用精确度量并仅产生单步撤销
    assert.equal(engine.doubleClick([60, 60]).type, 'editing-text');
    engine.updateStyle({color: '#3584e4', fontSize: 28});
    const commitRes = engine.commitText('标题', {width: 88, height: 42});
    assert.equal(commitRes.type, 'committed');
    assert.equal(engine.getRenderScene().items[0].color, '#3584e4');
    assert.equal(engine.getRenderScene().items[0].fontSize, 28);
    assert.equal(engine.getRenderScene().items[0].width, 88);
    assert.equal(engine.undo(), true);
    assert.equal(engine.getRenderScene().items[0].color, '#ff3b30');
    assert.equal(engine.getRenderScene().items[0].fontSize, 18);
});
