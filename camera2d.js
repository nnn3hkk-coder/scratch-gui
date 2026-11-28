// Мир, камера и сцены — расширение для TurboWarp (запускать БЕЗ песочницы).
// Мир может быть больше экрана: спрайты расставляются в любых координатах и работают всегда
// (касание, физика), а камера показывает только нужную часть мира.
(function (Scratch) {
    'use strict';

    if (!Scratch.extensions.unsandboxed) {
        throw new Error('Мир и камера: загрузите расширение с галочкой "Run extension without sandbox" (без песочницы).');
    }

    const vm = Scratch.vm;
    const runtime = vm.runtime;
    const num = v => Scratch.Cast.toNumber(v);
    const str = v => Scratch.Cast.toString(v);
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

    const MAIN_SCENE = 'main';

    // ------------------------------------------------------------------
    // Состояние
    // ------------------------------------------------------------------

    const stageW = () => runtime.stageWidth || 480;
    const stageH = () => runtime.stageHeight || 360;

    const makeState = () => ({
        x: 0, y: 0, w: stageW(), h: stageH(), defaultSize: true,
        world: null, // {minX,maxX,minY,maxY}
        clampToWorld: true,
        follow: null // {name, axes, offX, offY, smooth}
    });

    let S = makeState();
    let currentScene = MAIN_SCENE;
    /** имя сцены -> сохранённое состояние камеры */
    const scenes = new Map([[MAIN_SCENE, null]]);
    /** имя спрайта -> имя сцены */
    const sceneOf = new Map();
    /** id цели -> {target, offX, offY, size} (спрайты, закреплённые на экране) */
    const pins = new Map();
    /** активные плавные изменения */
    let tweens = [];
    let shake = null; // {power, time, total}
    let shakeOff = {x: 0, y: 0};

    let lastView = {x: 0, y: 0, w: 480, h: 360};
    let prevView = {x: 0, y: 0, w: 480, h: 360};

    const zoomOf = () => stageW() / S.w;

    // ------------------------------------------------------------------
    // Применение камеры к отрисовщику
    // ------------------------------------------------------------------

    const ortho = (l, r, b, t) => {
        const m = new Float32Array(16);
        m[0] = 2 / (r - l);
        m[5] = 2 / (t - b);
        m[10] = -1;
        m[12] = -(r + l) / (r - l);
        m[13] = -(t + b) / (t - b);
        m[15] = 1;
        return m;
    };

    const applyView = v => {
        const renderer = runtime.renderer;
        if (!renderer) return;
        const l = v.x - v.w / 2;
        const r = v.x + v.w / 2;
        const b = v.y - v.h / 2;
        const t = v.y + v.h / 2;
        renderer._xLeft = l;
        renderer._xRight = r;
        renderer._yBottom = b;
        renderer._yTop = t;
        renderer._projection = ortho(l, r, b, t);
    };

    const installed = {done: false};
    const install = () => {
        const renderer = runtime.renderer;
        if (!renderer || installed.done) return;
        installed.done = true;
        if (renderer.__camPatched) return;
        renderer.__camPatched = true;

        const origDraw = renderer.draw.bind(renderer);
        renderer.draw = function () {
            let v = lastView;
            if (runtime.interpolationEnabled && runtime._lastStepTime && runtime.currentStepTime) {
                const t = clamp((Date.now() - runtime._lastStepTime) / runtime.currentStepTime, 0, 1);
                v = {
                    x: prevView.x + (lastView.x - prevView.x) * t,
                    y: prevView.y + (lastView.y - prevView.y) * t,
                    w: prevView.w + (lastView.w - prevView.w) * t,
                    h: prevView.h + (lastView.h - prevView.h) * t
                };
            }
            applyView(v);
            return origDraw();
        };

        // Клики по спрайтам: переводим координаты холста в координаты текущего вида камеры
        const origPick = renderer.pick.bind(renderer);
        renderer.pick = function (cx, cy, tw, th, ids) {
            const ns = renderer._nativeSize || [stageW(), stageH()];
            const kx = S.w / ns[0];
            const ky = S.h / ns[1];
            return origPick(cx * kx, cy * ky, tw === undefined ? tw : tw * kx, th === undefined ? th : th * ky, ids);
        };

        // Мир больше сцены: рамки спрайтов мешают, а касание должно работать за экраном
        runtime.setRuntimeOptions({fencing: false});
    };

    // ------------------------------------------------------------------
    // Логика камеры
    // ------------------------------------------------------------------

    const EASE = {
        linear: t => t,
        smooth: t => t * t * (3 - 2 * t),
        out: t => 1 - Math.pow(1 - t, 3),
        in: t => t * t * t
    };

    const clampCamera = () => {
        if (!S.clampToWorld || !S.world) return;
        const wd = S.world;
        const halfW = S.w / 2;
        const halfH = S.h / 2;
        if (wd.maxX - wd.minX <= S.w) S.x = (wd.minX + wd.maxX) / 2;
        else S.x = clamp(S.x, wd.minX + halfW, wd.maxX - halfW);
        if (wd.maxY - wd.minY <= S.h) S.y = (wd.minY + wd.maxY) / 2;
        else S.y = clamp(S.y, wd.minY + halfH, wd.maxY - halfH);
    };

    const findTargetByName = (name, util) => {
        if (name === '_myself_') return util ? util.target : null;
        return runtime.getSpriteTargetByName(name) || null;
    };

    const finishTween = tw => {
        if (tw.resolve) tw.resolve();
    };

    const runTweens = dt => {
        let moved = false;
        const alive = [];
        for (const tw of tweens) {
            tw.t += dt;
            const k = tw.dur <= 0 ? 1 : clamp(tw.t / tw.dur, 0, 1);
            const e = (EASE[tw.ease] || EASE.linear)(k);
            if (tw.kind === 'zoom') {
                const z = tw.from * Math.pow(tw.to / tw.from, e);
                S.w = stageW() / z;
                S.h = stageH() / z;
                S.defaultSize = false;
            } else {
                S.x = tw.fromX + (tw.toX - tw.fromX) * e;
                S.y = tw.fromY + (tw.toY - tw.fromY) * e;
                moved = true;
            }
            if (k >= 1) finishTween(tw);
            else alive.push(tw);
        }
        tweens = alive;
        return moved;
    };

    const stepCamera = () => {
        install();
        const dt = (runtime.currentStepTime || 1000 / 30) / 1000;
        prevView = lastView;

        if (S.defaultSize) {
            S.w = stageW();
            S.h = stageH();
        }
        const tweenMoved = runTweens(dt);

        if (S.follow && !tweenMoved) {
            const f = S.follow;
            const target = runtime.getSpriteTargetByName(f.name);
            if (target) {
                const tx = target.x + f.offX;
                const ty = target.y + f.offY;
                const alpha = f.smooth <= 0 ? 1 : 1 - Math.pow(clamp(f.smooth, 0, 0.999), dt * 30);
                if (f.axes !== 'y') S.x += (tx - S.x) * alpha;
                if (f.axes !== 'x') S.y += (ty - S.y) * alpha;
            }
        }
        clampCamera();

        if (shake) {
            shake.time -= dt;
            if (shake.time <= 0) {
                shake = null;
                shakeOff = {x: 0, y: 0};
            } else {
                const p = shake.power * (shake.time / shake.total);
                shakeOff = {x: (Math.random() * 2 - 1) * p, y: (Math.random() * 2 - 1) * p};
            }
        }

        lastView = {x: S.x + shakeOff.x, y: S.y + shakeOff.y, w: S.w, h: S.h};
        placePins();
        enforceScenes();
        if (!runtime.renderer) return;
        applyView(lastView);
    };

    // ------------------------------------------------------------------
    // Закреплённые на экране спрайты (HUD)
    // ------------------------------------------------------------------

    /** Перед скриптами спрайт живёт в экранных координатах, как обычно в Scratch. */
    const pinsToScreen = () => {
        for (const rec of pins.values()) {
            if (!runtime.targets.includes(rec.target)) {
                pins.delete(rec.target.id);
                continue;
            }
            rec.target.setXY(rec.offX, rec.offY, true);
            rec.target.setSize(rec.size);
        }
    };

    /** После скриптов переносим его в мир так, чтобы на экране он остался на месте. */
    const placePins = () => {
        const k = S.w / stageW();
        for (const rec of pins.values()) {
            const t = rec.target;
            rec.offX = t.x;
            rec.offY = t.y;
            rec.size = t.size;
            t.setXY(S.x + rec.offX * k, S.y + rec.offY * k, true);
            t.setSize(rec.size * k);
        }
    };

    // ------------------------------------------------------------------
    // Сцены
    // ------------------------------------------------------------------

    const isActiveTarget = target => {
        if (!target || target.isStage) return true;
        const sc = sceneOf.get(target.getName());
        return !sc || sc === currentScene;
    };

    const enforceScenes = () => {
        if (sceneOf.size === 0 || !runtime.renderer) return;
        for (const t of runtime.targets) {
            if (t.isStage || t.drawableID === undefined || t.drawableID === null) continue;
            const sc = sceneOf.get(t.getName());
            if (sc && sc !== currentScene) runtime.renderer.updateDrawableVisible(t.drawableID, false);
        }
    };

    const restoreVisibility = () => {
        if (!runtime.renderer) return;
        for (const t of runtime.targets) {
            if (t.isStage || t.drawableID === undefined || t.drawableID === null) continue;
            if (isActiveTarget(t)) runtime.renderer.updateDrawableVisible(t.drawableID, t.visible);
        }
    };

    const switchScene = name => {
        if (name === currentScene) return;
        scenes.set(currentScene, S);
        currentScene = name;
        if (!scenes.has(name) || !scenes.get(name)) scenes.set(name, makeState());
        S = scenes.get(name);
        for (const tw of tweens) finishTween(tw);
        tweens = [];
        shake = null;
        shakeOff = {x: 0, y: 0};
        restoreVisibility();
        clampCamera();
        lastView = {x: S.x, y: S.y, w: S.w, h: S.h};
        prevView = lastView;
        enforceScenes();
    };

    // ------------------------------------------------------------------
    // Публичный мостик для других расширений (физика)
    // ------------------------------------------------------------------

    runtime.twmod = runtime.twmod || {};
    runtime.twmod.getWorld = () => S.world;
    runtime.twmod.isActive = isActiveTarget;

    const resetAll = () => {
        for (const tw of tweens) finishTween(tw);
        tweens = [];
        for (const rec of pins.values()) {
            const t = rec.target;
            if (runtime.targets.includes(t)) {
                t.setXY(rec.offX, rec.offY, true);
                t.setSize(rec.size);
            }
        }
        pins.clear();
        shake = null;
        shakeOff = {x: 0, y: 0};
        S = makeState();
        scenes.clear();
        scenes.set(MAIN_SCENE, null);
        currentScene = MAIN_SCENE;
        sceneOf.clear();
        lastView = {x: 0, y: 0, w: stageW(), h: stageH()};
        prevView = lastView;
        restoreVisibility();
        applyView(lastView);
    };

    runtime.on('BEFORE_EXECUTE', pinsToScreen);
    runtime.on('AFTER_EXECUTE', stepCamera);
    runtime.on('PROJECT_START', resetAll);
    runtime.on('PROJECT_STOP_ALL', resetAll);
    install();

    // ------------------------------------------------------------------
    // Блоки
    // ------------------------------------------------------------------

    const startTween = (tw, wait) => {
        for (const old of tweens) {
            if (old.kind === tw.kind) finishTween(old);
        }
        tweens = tweens.filter(o => o.kind !== tw.kind);
        const p = new Promise(resolve => {
            tw.resolve = resolve;
        });
        if (tw.dur <= 0) {
            tweens.push(tw);
            runTweens(0);
            return;
        }
        tweens.push(tw);
        if (wait) return p;
    };

    const BT = Scratch.BlockType;
    const AT = Scratch.ArgumentType;

    class Camera2D {
        getInfo () {
            return {
                id: 'camera2dmod',
                name: 'Мир и камера',
                color1: '#2e9bd6',
                color2: '#2686b8',
                color3: '#1f719c',
                blocks: [
                    {blockType: BT.LABEL, text: 'Мир'},
                    {
                        opcode: 'setWorld',
                        blockType: BT.COMMAND,
                        text: 'размер мира: X от [MINX] до [MAXX], Y от [MINY] до [MAXY]',
                        arguments: {
                            MINX: {type: AT.NUMBER, defaultValue: -240},
                            MAXX: {type: AT.NUMBER, defaultValue: 5000},
                            MINY: {type: AT.NUMBER, defaultValue: -180},
                            MAXY: {type: AT.NUMBER, defaultValue: 180}
                        }
                    },
                    {opcode: 'noWorld', blockType: BT.COMMAND, text: 'мир без границ'},
                    {
                        opcode: 'setClamp',
                        blockType: BT.COMMAND,
                        text: 'не выпускать камеру за границы мира: [YN]',
                        arguments: {YN: {type: AT.STRING, menu: 'YESNO', defaultValue: 'yes'}}
                    },
                    '---',
                    {blockType: BT.LABEL, text: 'Камера'},
                    {
                        opcode: 'camGoto',
                        blockType: BT.COMMAND,
                        text: 'камера: перейти в X: [X] Y: [Y]',
                        arguments: {X: {type: AT.NUMBER, defaultValue: 0}, Y: {type: AT.NUMBER, defaultValue: 0}}
                    },
                    {
                        opcode: 'camChange',
                        blockType: BT.COMMAND,
                        text: 'камера: сдвинуть на X: [X] Y: [Y]',
                        arguments: {X: {type: AT.NUMBER, defaultValue: 10}, Y: {type: AT.NUMBER, defaultValue: 0}}
                    },
                    {
                        opcode: 'camSize',
                        blockType: BT.COMMAND,
                        text: 'размер камеры: ширина [W] высота [H]',
                        arguments: {W: {type: AT.NUMBER, defaultValue: 480}, H: {type: AT.NUMBER, defaultValue: 360}}
                    },
                    {
                        opcode: 'camZoom',
                        blockType: BT.COMMAND,
                        text: 'масштаб камеры [Z] (1 = обычный)',
                        arguments: {Z: {type: AT.NUMBER, defaultValue: 1}}
                    },
                    {
                        opcode: 'zoomTo',
                        blockType: BT.COMMAND,
                        text: 'приблизить до [Z] за [T] с, [EASE], ждать: [WAIT]',
                        arguments: {
                            Z: {type: AT.NUMBER, defaultValue: 2},
                            T: {type: AT.NUMBER, defaultValue: 1},
                            EASE: {type: AT.STRING, menu: 'EASES', defaultValue: 'smooth'},
                            WAIT: {type: AT.STRING, menu: 'YESNO', defaultValue: 'yes'}
                        }
                    },
                    {
                        opcode: 'moveTo',
                        blockType: BT.COMMAND,
                        text: 'плавно сдвинуть камеру в X: [X] Y: [Y] за [T] с, [EASE], ждать: [WAIT]',
                        arguments: {
                            X: {type: AT.NUMBER, defaultValue: 0},
                            Y: {type: AT.NUMBER, defaultValue: 0},
                            T: {type: AT.NUMBER, defaultValue: 1},
                            EASE: {type: AT.STRING, menu: 'EASES', defaultValue: 'smooth'},
                            WAIT: {type: AT.STRING, menu: 'YESNO', defaultValue: 'yes'}
                        }
                    },
                    {
                        opcode: 'doShake',
                        blockType: BT.COMMAND,
                        text: 'тряска камеры: сила [P] на [T] с',
                        arguments: {P: {type: AT.NUMBER, defaultValue: 10}, T: {type: AT.NUMBER, defaultValue: 0.5}}
                    },
                    {opcode: 'resetCamera', blockType: BT.COMMAND, text: 'сбросить камеру'},
                    '---',
                    {blockType: BT.LABEL, text: 'Слежение'},
                    {
                        opcode: 'follow',
                        blockType: BT.COMMAND,
                        text: 'камера следует за [WHO] по [AXES]',
                        arguments: {
                            WHO: {type: AT.STRING, menu: 'SPRITES', defaultValue: '_myself_'},
                            AXES: {type: AT.STRING, menu: 'AXES', defaultValue: 'xy'}
                        }
                    },
                    {opcode: 'unfollow', blockType: BT.COMMAND, text: 'камера больше не следует'},
                    {
                        opcode: 'followOffset',
                        blockType: BT.COMMAND,
                        text: 'сдвиг слежения X: [X] Y: [Y]',
                        arguments: {X: {type: AT.NUMBER, defaultValue: 100}, Y: {type: AT.NUMBER, defaultValue: 0}}
                    },
                    {
                        opcode: 'followSmooth',
                        blockType: BT.COMMAND,
                        text: 'плавность слежения [S] (0 = жёстко, 0.9 = очень плавно)',
                        arguments: {S: {type: AT.NUMBER, defaultValue: 0.5}}
                    },
                    {
                        opcode: 'pin',
                        blockType: BT.COMMAND,
                        text: 'закрепить этот спрайт на экране: [YN]',
                        arguments: {YN: {type: AT.STRING, menu: 'YESNO', defaultValue: 'yes'}}
                    },
                    '---',
                    {blockType: BT.LABEL, text: 'Сцены'},
                    {
                        opcode: 'gotoScene',
                        blockType: BT.COMMAND,
                        text: 'перейти в сцену [NAME]',
                        arguments: {NAME: {type: AT.STRING, defaultValue: 'level1'}}
                    },
                    {
                        opcode: 'spriteScene',
                        blockType: BT.COMMAND,
                        text: 'этот спрайт принадлежит сцене [NAME]',
                        arguments: {NAME: {type: AT.STRING, defaultValue: 'level1'}}
                    },
                    {opcode: 'spriteGlobal', blockType: BT.COMMAND, text: 'этот спрайт виден во всех сценах'},
                    {opcode: 'sceneName', blockType: BT.REPORTER, text: 'текущая сцена'},
                    {
                        opcode: 'sceneActive',
                        blockType: BT.BOOLEAN,
                        text: 'сцена [NAME] активна?',
                        arguments: {NAME: {type: AT.STRING, defaultValue: 'level1'}}
                    },
                    {opcode: 'spriteActive', blockType: BT.BOOLEAN, text: 'этот спрайт в активной сцене?'},
                    {
                        opcode: 'whenScene',
                        blockType: BT.HAT,
                        text: 'когда началась сцена [NAME]',
                        isEdgeActivated: true,
                        arguments: {NAME: {type: AT.STRING, defaultValue: 'level1'}}
                    },
                    '---',
                    {blockType: BT.LABEL, text: 'Данные'},
                    {opcode: 'camX', blockType: BT.REPORTER, text: 'камера X'},
                    {opcode: 'camY', blockType: BT.REPORTER, text: 'камера Y'},
                    {opcode: 'camW', blockType: BT.REPORTER, text: 'ширина камеры'},
                    {opcode: 'camH', blockType: BT.REPORTER, text: 'высота камеры'},
                    {opcode: 'camZ', blockType: BT.REPORTER, text: 'масштаб камеры'},
                    {opcode: 'mouseX', blockType: BT.REPORTER, text: 'X мыши в мире'},
                    {opcode: 'mouseY', blockType: BT.REPORTER, text: 'Y мыши в мире'},
                    {
                        opcode: 'worldEdge',
                        blockType: BT.REPORTER,
                        text: 'граница мира [SIDE]',
                        arguments: {SIDE: {type: AT.STRING, menu: 'SIDES', defaultValue: 'maxX'}}
                    },
                    {opcode: 'inView', blockType: BT.BOOLEAN, text: 'этот спрайт в поле зрения камеры?'}
                ],
                menus: {
                    YESNO: {acceptReporters: false, items: [
                        {text: 'да', value: 'yes'},
                        {text: 'нет', value: 'no'}
                    ]},
                    EASES: {acceptReporters: false, items: [
                        {text: 'равномерно', value: 'linear'},
                        {text: 'плавно', value: 'smooth'},
                        {text: 'быстро, потом медленно', value: 'out'},
                        {text: 'медленно, потом быстро', value: 'in'}
                    ]},
                    AXES: {acceptReporters: false, items: [
                        {text: 'обеим осям', value: 'xy'},
                        {text: 'только X', value: 'x'},
                        {text: 'только Y', value: 'y'}
                    ]},
                    SIDES: {acceptReporters: false, items: [
                        {text: 'левая (мин X)', value: 'minX'},
                        {text: 'правая (макс X)', value: 'maxX'},
                        {text: 'нижняя (мин Y)', value: 'minY'},
                        {text: 'верхняя (макс Y)', value: 'maxY'}
                    ]},
                    SPRITES: {acceptReporters: true, items: 'spritesMenu'}
                }
            };
        }

        spritesMenu () {
            const items = [{text: 'этот спрайт', value: '_myself_'}];
            const seen = new Set();
            for (const t of runtime.targets) {
                if (t.isStage || !t.isOriginal) continue;
                const name = t.getName();
                if (seen.has(name)) continue;
                seen.add(name);
                items.push({text: name, value: name});
            }
            return items;
        }

        // --- мир
        setWorld (args) {
            const a = num(args.MINX);
            const b = num(args.MAXX);
            const c = num(args.MINY);
            const d = num(args.MAXY);
            S.world = {minX: Math.min(a, b), maxX: Math.max(a, b), minY: Math.min(c, d), maxY: Math.max(c, d)};
            clampCamera();
        }

        noWorld () {
            S.world = null;
        }

        setClamp (args) {
            S.clampToWorld = args.YN !== 'no';
            clampCamera();
        }

        // --- камера
        camGoto (args) {
            tweens = tweens.filter(t => t.kind !== 'move');
            S.x = num(args.X);
            S.y = num(args.Y);
            clampCamera();
        }

        camChange (args) {
            S.x += num(args.X);
            S.y += num(args.Y);
            clampCamera();
        }

        camSize (args) {
            S.w = Math.max(1, num(args.W));
            S.h = Math.max(1, num(args.H));
            S.defaultSize = false;
            clampCamera();
        }

        camZoom (args) {
            const z = Math.max(0.01, num(args.Z));
            S.w = stageW() / z;
            S.h = stageH() / z;
            S.defaultSize = false;
            clampCamera();
        }

        zoomTo (args) {
            const to = Math.max(0.01, num(args.Z));
            return startTween({
                kind: 'zoom', t: 0, dur: Math.max(0, num(args.T)), ease: args.EASE,
                from: zoomOf(), to
            }, args.WAIT !== 'no');
        }

        moveTo (args) {
            return startTween({
                kind: 'move', t: 0, dur: Math.max(0, num(args.T)), ease: args.EASE,
                fromX: S.x, fromY: S.y, toX: num(args.X), toY: num(args.Y)
            }, args.WAIT !== 'no');
        }

        doShake (args) {
            const total = Math.max(0.01, num(args.T));
            shake = {power: Math.max(0, num(args.P)), time: total, total};
        }

        resetCamera () {
            for (const tw of tweens) finishTween(tw);
            tweens = [];
            S.x = 0;
            S.y = 0;
            S.defaultSize = true;
            S.w = stageW();
            S.h = stageH();
            S.follow = null;
            clampCamera();
        }

        // --- слежение
        follow (args, util) {
            const target = findTargetByName(str(args.WHO), util);
            if (!target || target.isStage) return;
            const prev = S.follow;
            S.follow = {
                name: target.getName(),
                axes: ['x', 'y'].includes(args.AXES) ? args.AXES : 'xy',
                offX: prev ? prev.offX : 0,
                offY: prev ? prev.offY : 0,
                smooth: prev ? prev.smooth : 0.5
            };
        }

        unfollow () {
            S.follow = null;
        }

        followOffset (args) {
            if (!S.follow) return;
            S.follow.offX = num(args.X);
            S.follow.offY = num(args.Y);
        }

        followSmooth (args) {
            if (!S.follow) return;
            S.follow.smooth = clamp(num(args.S), 0, 0.999);
        }

        pin (args, util) {
            const t = util.target;
            if (t.isStage) return;
            if (args.YN === 'no') {
                const rec = pins.get(t.id);
                if (!rec) return;
                const k = S.w / stageW();
                pins.delete(t.id);
                t.setXY(S.x + t.x * k, S.y + t.y * k, true);
                t.setSize(t.size * k);
                return;
            }
            if (pins.has(t.id)) return;
            const k = stageW() / S.w;
            pins.set(t.id, {target: t, offX: (t.x - S.x) * k, offY: (t.y - S.y) * k, size: t.size * k});
            // прямо сейчас спрайт в мире; следующий кадр сам переведёт его в экранные координаты
            const rec = pins.get(t.id);
            t.setXY(rec.offX, rec.offY, true);
            t.setSize(rec.size);
        }

        // --- сцены
        gotoScene (args) {
            const name = str(args.NAME) || MAIN_SCENE;
            switchScene(name);
        }

        spriteScene (args, util) {
            if (util.target.isStage) return;
            const name = str(args.NAME) || MAIN_SCENE;
            sceneOf.set(util.target.getName(), name);
            if (!scenes.has(name)) scenes.set(name, null);
            if (!isActiveTarget(util.target) && runtime.renderer) {
                runtime.renderer.updateDrawableVisible(util.target.drawableID, false);
            }
        }

        spriteGlobal (args, util) {
            sceneOf.delete(util.target.getName());
            restoreVisibility();
        }

        sceneName () {
            return currentScene;
        }

        sceneActive (args) {
            return str(args.NAME) === currentScene;
        }

        spriteActive (args, util) {
            return isActiveTarget(util.target);
        }

        whenScene (args) {
            return str(args.NAME) === currentScene;
        }

        // --- данные
        camX () {
            return S.x;
        }

        camY () {
            return S.y;
        }

        camW () {
            return S.w;
        }

        camH () {
            return S.h;
        }

        camZ () {
            return zoomOf();
        }

        mouseX () {
            const m = runtime.ioDevices.mouse;
            return S.x + m.getScratchX() * (S.w / stageW());
        }

        mouseY () {
            const m = runtime.ioDevices.mouse;
            return S.y + m.getScratchY() * (S.h / stageH());
        }

        worldEdge (args) {
            const wd = S.world;
            if (!wd) return 0;
            return wd[args.SIDE] || 0;
        }

        inView (args, util) {
            const b = util.target.getBounds();
            if (!b) return false;
            return b.right >= S.x - S.w / 2 && b.left <= S.x + S.w / 2 &&
                b.top >= S.y - S.h / 2 && b.bottom <= S.y + S.h / 2;
        }
    }

    Scratch.extensions.register(new Camera2D());
    if (Scratch.__testHooks) {
        Scratch.__testHooks({
            getState: () => S, getView: () => lastView, stepCamera, pinsToScreen, resetAll,
            currentScene: () => currentScene, applyView
        });
    }
}(Scratch));
