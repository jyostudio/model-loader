/*
ISC License

Copyright (c) 2024, Mapbox

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

自 earcut 3.0.2（https://github.com/mapbox/earcut）vendored，用于 COLLADA
带孔多边形的三角剖分。算法逻辑保持未修改，仅将注释与说明中的自然语言中文化。
*/
// @ts-nocheck -- vendored JavaScript；类型声明见 ./earcut.d.ts。

/**
 * 使用耳切法对二维多边形（可带孔洞）进行三角剖分。
 * @param {ArrayLike<number>} data 按 [x0, y0, x1, y1, ...] 平铺的顶点坐标；`dim` 大于 2 时可包含额外维度。
 * @param {ArrayLike<number> | null} [holeIndices] 各孔洞环起始顶点在 `data` 中的索引（以顶点计，而非坐标分量）；无孔洞时可为空。
 * @param {number} [dim] 每个顶点的坐标分量数，默认值为 2。
 * @returns {number[]} 三角形顶点索引三元组组成的扁平数组。
 */
export default function earcut(data, holeIndices, dim = 2) {

    const hasHoles = holeIndices && holeIndices.length;
    const outerLen = hasHoles ? holeIndices[0] * dim : data.length;
    let outerNode = linkedList(data, 0, outerLen, dim, true);
    const triangles = [];

    if (!outerNode || outerNode.next === outerNode.prev) return triangles;

    let minX, minY, invSize;

    if (hasHoles) outerNode = eliminateHoles(data, holeIndices, outerNode, dim);

    // 如果形状不够简单，稍后会使用 z 序曲线哈希；先计算多边形的包围盒
    if (data.length > 80 * dim) {
        minX = data[0];
        minY = data[1];
        let maxX = minX;
        let maxY = minY;

        for (let i = dim; i < outerLen; i += dim) {
            const x = data[i];
            const y = data[i + 1];
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }

        // 稍后用 minX、minY 和 invSize 把坐标变换为整数，以便计算 z 序
        invSize = Math.max(maxX - minX, maxY - minY);
        invSize = invSize !== 0 ? 32767 / invSize : 0;
    }

    earcutLinked(outerNode, triangles, dim, minX, minY, invSize, 0);

    return triangles;
}

/**
 * 按指定的环绕方向，将 `data` 在 `[start, end)` 范围内的顶点构造成循环双向链表。
 * @param {ArrayLike<number>} data 顶点坐标扁平数组。
 * @param {number} start 起始顶点在坐标数组中的偏移。
 * @param {number} end 结束位置（不含）在坐标数组中的偏移。
 * @param {number} dim 每个顶点的坐标分量数。
 * @param {boolean} clockwise 期望的环绕方向；true 表示顺时针，false 表示逆时针。
 * @returns {Object|undefined} 链表的尾节点（循环链表的入口）；无顶点时为 undefined。
 */
function linkedList(data, start, end, dim, clockwise) {
    let last;

    if (clockwise === (signedArea(data, start, end, dim) > 0)) {
        for (let i = start; i < end; i += dim) last = insertNode(i / dim | 0, data[i], data[i + 1], last);
    } else {
        for (let i = end - dim; i >= start; i -= dim) last = insertNode(i / dim | 0, data[i], data[i + 1], last);
    }

    if (last && equals(last, last.next)) {
        removeNode(last);
        last = last.next;
    }

    return last;
}

/**
 * 移除环节点中与相邻点重合、共线或退化的点（Steiner 点除外）。
 * @param {Object} start 环的起始节点。
 * @param {Object} [end] 环的结束节点；省略时使用起始节点。
 * @returns {Object|undefined} 过滤后的环节点；输入为空时返回原值。
 */
function filterPoints(start, end) {
    if (!start) return start;
    if (!end) end = start;

    let p = start,
        again;
    do {
        again = false;

        if (!p.steiner && (equals(p, p.next) || area(p.prev, p, p.next) === 0)) {
            removeNode(p);
            p = end = p.prev;
            if (p === p.next) break;
            again = true;

        } else {
            p = p.next;
        }
    } while (again || p !== end);

    return end;
}

/**
 * 耳切主循环：在链表中不断切除耳三角形，卡住时依次尝试过滤、局部修复与拆分。
 * @param {Object} ear 当前候选耳节点（环入口）。
 * @param {number[]} triangles 用于追加三角形顶点索引的输出数组。
 * @param {number} dim 每个顶点的坐标分量数。
 * @param {number} minX 多边形包围盒的最小 X（用于 z 序哈希）。
 * @param {number} minY 多边形包围盒的最小 Y。
 * @param {number} invSize z 序变换的缩放因子（32767 除以包围盒较长边）；无哈希时为 0。
 * @param {number} pass 重试阶段：0 为正常耳切，1 为过滤后重试，2 为局部修复自交后重试。
 */
function earcutLinked(ear, triangles, dim, minX, minY, invSize, pass) {
    if (!ear) return;

    // 按 z 序链接多边形节点
    if (!pass && invSize) indexCurve(ear, minX, minY, invSize);

    let stop = ear;

    // 遍历各个耳，逐个切下
    while (ear.prev !== ear.next) {
        const prev = ear.prev;
        const next = ear.next;

        if (invSize ? isEarHashed(ear, minX, minY, invSize) : isEar(ear)) {
            triangles.push(prev.i, ear.i, next.i); // 切下该三角形

            removeNode(ear);

            // 跳过下一个顶点可以减少狭长三角形
            ear = next.next;
            stop = next.next;

            continue;
        }

        ear = next;

        // 如果已遍历整个剩余多边形仍找不到耳
        if (ear === stop) {
            // 尝试过滤冗余点后重新切分
            if (!pass) {
                earcutLinked(filterPoints(ear), triangles, dim, minX, minY, invSize, 1);

            // 若仍失败，尝试在局部修复所有小型自交
            } else if (pass === 1) {
                ear = cureLocalIntersections(filterPoints(ear), triangles);
                earcutLinked(ear, triangles, dim, minX, minY, invSize, 2);

            // 最后手段：尝试把剩余多边形拆成两部分
            } else if (pass === 2) {
                splitEarcut(ear, triangles, dim, minX, minY, invSize);
            }

            break;
        }
    }
}

/**
 * 判断节点 `ear` 与其前后节点是否构成有效耳（三角形内部不含其他凹顶点）。
 * @param {Object} ear 候选耳节点。
 * @returns {boolean} 是有效耳时返回 true。
 */
function isEar(ear) {
    const a = ear.prev,
        b = ear,
        c = ear.next;

    if (area(a, b, c) >= 0) return false; // 凹顶点不能作为耳

    // 确认候选耳的三角形内没有其他点
    const ax = a.x, bx = b.x, cx = c.x, ay = a.y, by = b.y, cy = c.y;

    // 三角形包围盒
    const x0 = Math.min(ax, bx, cx),
        y0 = Math.min(ay, by, cy),
        x1 = Math.max(ax, bx, cx),
        y1 = Math.max(ay, by, cy);

    let p = c.next;
    while (p !== a) {
        if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1 &&
            pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, p.x, p.y) &&
            area(p.prev, p, p.next) >= 0) return false;
        p = p.next;
    }

    return true;
}

/**
 * 使用 z 序哈希加速判断候选节点是否构成有效耳。
 * @param {Object} ear 候选耳节点。
 * @param {number} minX 多边形包围盒的最小 X。
 * @param {number} minY 多边形包围盒的最小 Y。
 * @param {number} invSize z 序变换的缩放因子。
 * @returns {boolean} 是有效耳时返回 true。
 */
function isEarHashed(ear, minX, minY, invSize) {
    const a = ear.prev,
        b = ear,
        c = ear.next;

    if (area(a, b, c) >= 0) return false; // 凹顶点不能作为耳

    const ax = a.x, bx = b.x, cx = c.x, ay = a.y, by = b.y, cy = c.y;

    // 三角形包围盒
    const x0 = Math.min(ax, bx, cx),
        y0 = Math.min(ay, by, cy),
        x1 = Math.max(ax, bx, cx),
        y1 = Math.max(ay, by, cy);

    // 当前三角形包围盒对应的 z 序范围
    const minZ = zOrder(x0, y0, minX, minY, invSize),
        maxZ = zOrder(x1, y1, minX, minY, invSize);

    let p = ear.prevZ,
        n = ear.nextZ;

    // 向两个方向查找位于三角形内的点
    while (p && p.z >= minZ && n && n.z <= maxZ) {
        if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1 && p !== a && p !== c &&
            pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, p.x, p.y) && area(p.prev, p, p.next) >= 0) return false;
        p = p.prevZ;

        if (n.x >= x0 && n.x <= x1 && n.y >= y0 && n.y <= y1 && n !== a && n !== c &&
            pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, n.x, n.y) && area(n.prev, n, n.next) >= 0) return false;
        n = n.nextZ;
    }

    // 按 z 序递减方向查找剩余的点
    while (p && p.z >= minZ) {
        if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1 && p !== a && p !== c &&
            pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, p.x, p.y) && area(p.prev, p, p.next) >= 0) return false;
        p = p.prevZ;
    }

    // 按 z 序递增方向查找剩余的点
    while (n && n.z <= maxZ) {
        if (n.x >= x0 && n.x <= x1 && n.y >= y0 && n.y <= y1 && n !== a && n !== c &&
            pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, n.x, n.y) && area(n.prev, n, n.next) >= 0) return false;
        n = n.nextZ;
    }

    return true;
}

/**
 * 遍历环并修复局部的小型自交：对相交的相邻边切出三角形并移除相关节点。
 * @param {Object} start 环的起始节点。
 * @param {number[]} triangles 用于追加三角形顶点索引的输出数组。
 * @returns {Object} 修复后的环节点。
 */
function cureLocalIntersections(start, triangles) {
    let p = start;
    do {
        const a = p.prev,
            b = p.next.next;

        if (!equals(a, b) && intersects(a, p, p.next, b) && locallyInside(a, b) && locallyInside(b, a)) {

            triangles.push(a.i, p.i, b.i);

            // 移除涉及的两个节点
            removeNode(p);
            removeNode(p.next);

            p = start = b;
        }
        p = p.next;
    } while (p !== start);

    return filterPoints(p);
}

/**
 * 寻找一条有效对角线把多边形拆成两部分，再分别执行耳切。
 * @param {Object} start 环的起始节点。
 * @param {number[]} triangles 用于追加三角形顶点索引的输出数组。
 * @param {number} dim 每个顶点的坐标分量数。
 * @param {number} minX 多边形包围盒的最小 X。
 * @param {number} minY 多边形包围盒的最小 Y。
 * @param {number} invSize z 序变换的缩放因子。
 */
function splitEarcut(start, triangles, dim, minX, minY, invSize) {
    // 查找把多边形分成两部分的有效对角线
    let a = start;
    do {
        let b = a.next.next;
        while (b !== a.prev) {
            if (a.i !== b.i && isValidDiagonal(a, b)) {
                // 沿对角线把多边形拆成两部分
                let c = splitPolygon(a, b);

                // 过滤切口附近的共线点
                a = filterPoints(a, a.next);
                c = filterPoints(c, c.next);

                // 对拆分后的两部分分别运行 earcut
                earcutLinked(a, triangles, dim, minX, minY, invSize, 0);
                earcutLinked(c, triangles, dim, minX, minY, invSize, 0);
                return;
            }
            b = b.next;
        }
        a = a.next;
    } while (a !== start);
}

/**
 * 将所有孔洞环通过桥接并入外环，得到无孔洞的单环多边形。
 * @param {ArrayLike<number>} data 顶点坐标扁平数组。
 * @param {ArrayLike<number>} holeIndices 各孔洞环起始顶点的索引数组。
 * @param {Object} outerNode 外环节点。
 * @param {number} dim 每个顶点的坐标分量数。
 * @returns {Object} 合并孔洞后的外环节点。
 */
function eliminateHoles(data, holeIndices, outerNode, dim) {
    const queue = [];

    for (let i = 0, len = holeIndices.length; i < len; i++) {
        const start = holeIndices[i] * dim;
        const end = i < len - 1 ? holeIndices[i + 1] * dim : data.length;
        const list = linkedList(data, start, end, dim, false);
        if (list === list.next) list.steiner = true;
        queue.push(getLeftmost(list));
    }

    queue.sort(compareXYSlope);

    // 从左到右依次处理孔洞
    for (let i = 0; i < queue.length; i++) {
        outerNode = eliminateHole(queue[i], outerNode);
    }

    return outerNode;
}

/**
 * 按 X 坐标、Y 坐标及出边斜率比较两个孔洞的最左点，用于孔洞排序。
 * @param {Object} a 第一个孔洞的最左节点。
 * @param {Object} b 第二个孔洞的最左节点。
 * @returns {number} 比较结果（负数、0 或正数）。
 */
function compareXYSlope(a, b) {
    let result = a.x - b.x;
    // 当两个孔洞的最左点重合于同一顶点时，按逆时针顺序对孔洞排序，
    // 这样寻找与外环的桥时总能选中它们相遇的那个顶点。
    if (result === 0) {
        result = a.y - b.y;
        if (result === 0) {
            const aSlope = (a.next.y - a.y) / (a.next.x - a.x);
            const bSlope = (b.next.y - b.y) / (b.next.x - b.x);
            result = aSlope - bSlope;
        }
    }
    return result;
}

/**
 * 为单个孔洞寻找与外环相连的桥，并完成合并。
 * @param {Object} hole 孔洞的最左节点。
 * @param {Object} outerNode 外环节点。
 * @returns {Object} 合并后的外环节点。
 */
function eliminateHole(hole, outerNode) {
    const bridge = findHoleBridge(hole, outerNode);
    if (!bridge) {
        return outerNode;
    }

    const bridgeReverse = splitPolygon(bridge, hole);

    // 过滤切口附近的共线点
    filterPoints(bridgeReverse, bridgeReverse.next);
    return filterPoints(bridge, bridge.next);
}

/**
 * 使用 David Eberly 的算法，为孔洞的最左点寻找可连接外环的桥接顶点。
 * @param {Object} hole 孔洞的最左节点。
 * @param {Object} outerNode 外环节点（环入口）。
 * @returns {Object|null} 选中的外环桥接节点；不存在时返回 null。
 */
function findHoleBridge(hole, outerNode) {
    let p = outerNode;
    const hx = hole.x;
    const hy = hole.y;
    let qx = -Infinity;
    let m;

    // 从孔洞最左点向左作射线，寻找与之相交的边；
    // 取该边中 x 较小的端点作为候选连接点，
    // 若交点恰为顶点，则直接选择该顶点。
    if (equals(hole, p)) return p;
    do {
        if (equals(hole, p.next)) return p.next;
        else if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
            const x = p.x + (hy - p.y) * (p.next.x - p.x) / (p.next.y - p.y);
            if (x <= hx && x > qx) {
                qx = x;
                m = p.x < p.next.x ? p : p.next;
                if (x === hx) return m; // 孔洞接触到外环边，选择最左端点
            }
        }
        p = p.next;
    } while (p !== outerNode);

    if (!m) return null;

    // 查找位于“孔洞点、射线交点与端点”构成的三角形内的点；
    // 若没有找到点，则当前连接有效；
    // 否则选择与射线夹角最小的点作为连接点。

    const stop = m;
    const mx = m.x;
    const my = m.y;
    let tanMin = Infinity;

    p = m;

    do {
        if (hx >= p.x && p.x >= mx && hx !== p.x &&
                pointInTriangle(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, p.x, p.y)) {

            const tan = Math.abs(hy - p.y) / (hx - p.x); // 与射线夹角的正切值

            if (locallyInside(p, hole) &&
                (tan < tanMin || (tan === tanMin && (p.x > m.x || (p.x === m.x && sectorContainsSector(m, p)))))) {
                m = p;
                tanMin = tan;
            }
        }

        p = p.next;
    } while (p !== stop);

    return m;
}

/**
 * 判断顶点 m 处的扇形区域是否包含顶点 p 处的扇形区域（两者位于相同坐标时）。
 * @param {Object} m 目标顶点节点。
 * @param {Object} p 待判断的顶点节点。
 * @returns {boolean} 包含时返回 true。
 */
function sectorContainsSector(m, p) {
    return area(m.prev, m, p.prev) < 0 && area(p.next, m, m.next) < 0;
}

/**
 * 按 z 序为环上所有节点建立 `prevZ`/`nextZ` 双向链表并排序。
 * @param {Object} start 环的起始节点。
 * @param {number} minX 包围盒的最小 X。
 * @param {number} minY 包围盒的最小 Y。
 * @param {number} invSize z 序变换的缩放因子。
 */
function indexCurve(start, minX, minY, invSize) {
    let p = start;
    do {
        if (p.z === 0) p.z = zOrder(p.x, p.y, minX, minY, invSize);
        p.prevZ = p.prev;
        p.nextZ = p.next;
        p = p.next;
    } while (p !== start);

    p.prevZ.nextZ = null;
    p.prevZ = null;

    sortLinked(p);
}

/**
 * 使用 Simon Tatham 的链表归并排序算法按 z 值升序排序链表。
 * 算法说明：http://www.chiark.greenend.org.uk/~sgtatham/algorithms/listsort.html
 * @param {Object} list z 序链表的头节点。
 * @returns {Object} 排序后的链表头节点。
 */
function sortLinked(list) {
    let numMerges;
    let inSize = 1;

    do {
        let p = list;
        let e;
        list = null;
        let tail = null;
        numMerges = 0;

        while (p) {
            numMerges++;
            let q = p;
            let pSize = 0;
            for (let i = 0; i < inSize; i++) {
                pSize++;
                q = q.nextZ;
                if (!q) break;
            }
            let qSize = inSize;

            while (pSize > 0 || (qSize > 0 && q)) {

                if (pSize !== 0 && (qSize === 0 || !q || p.z <= q.z)) {
                    e = p;
                    p = p.nextZ;
                    pSize--;
                } else {
                    e = q;
                    q = q.nextZ;
                    qSize--;
                }

                if (tail) tail.nextZ = e;
                else list = e;

                e.prevZ = tail;
                tail = e;
            }

            p = q;
        }

        tail.nextZ = null;
        inSize *= 2;

    } while (numMerges > 1);

    return list;
}

/**
 * 根据坐标与包围盒缩放因子计算点的 Morton（z 序）编码。
 * @param {number} x 点的 X 坐标。
 * @param {number} y 点的 Y 坐标。
 * @param {number} minX 包围盒的最小 X。
 * @param {number} minY 包围盒的最小 Y。
 * @param {number} invSize 缩放因子。
 * @returns {number} 32 位 z 序值。
 */
function zOrder(x, y, minX, minY, invSize) {
    // 把坐标变换到非负的 15 位整数范围
    x = (x - minX) * invSize | 0;
    y = (y - minY) * invSize | 0;

    x = (x | (x << 8)) & 0x00FF00FF;
    x = (x | (x << 4)) & 0x0F0F0F0F;
    x = (x | (x << 2)) & 0x33333333;
    x = (x | (x << 1)) & 0x55555555;

    y = (y | (y << 8)) & 0x00FF00FF;
    y = (y | (y << 4)) & 0x0F0F0F0F;
    y = (y | (y << 2)) & 0x33333333;
    y = (y | (y << 1)) & 0x55555555;

    return x | (y << 1);
}

/**
 * 查找环上最靠左的节点（X 最小；X 相同时取 Y 最小）。
 * @param {Object} start 环的起始节点。
 * @returns {Object} 最左节点。
 */
function getLeftmost(start) {
    let p = start,
        leftmost = start;
    do {
        if (p.x < leftmost.x || (p.x === leftmost.x && p.y < leftmost.y)) leftmost = p;
        p = p.next;
    } while (p !== start);

    return leftmost;
}

/**
 * 判断点 P 是否位于凸三角形 ABC 内（包含边界）。
 * @param {number} ax 顶点 A 的 X 坐标。
 * @param {number} ay 顶点 A 的 Y 坐标。
 * @param {number} bx 顶点 B 的 X 坐标。
 * @param {number} by 顶点 B 的 Y 坐标。
 * @param {number} cx 顶点 C 的 X 坐标。
 * @param {number} cy 顶点 C 的 Y 坐标。
 * @param {number} px 点 P 的 X 坐标。
 * @param {number} py 点 P 的 Y 坐标。
 * @returns {boolean} 位于三角形内时返回 true。
 */
function pointInTriangle(ax, ay, bx, by, cx, cy, px, py) {
    return (cx - px) * (ay - py) >= (ax - px) * (cy - py) &&
           (ax - px) * (by - py) >= (bx - px) * (ay - py) &&
           (bx - px) * (cy - py) >= (cx - px) * (by - py);
}

/**
 * 判断点是否位于凸三角形 ABC 内（包含边界），但点与顶点 A 重合时返回 false。
 * @param {number} ax 顶点 A 的 X 坐标。
 * @param {number} ay 顶点 A 的 Y 坐标。
 * @param {number} bx 顶点 B 的 X 坐标。
 * @param {number} by 顶点 B 的 Y 坐标。
 * @param {number} cx 顶点 C 的 X 坐标。
 * @param {number} cy 顶点 C 的 Y 坐标。
 * @param {number} px 点 P 的 X 坐标。
 * @param {number} py 点 P 的 Y 坐标。
 * @returns {boolean} 位于三角形内且不与 A 重合时返回 true。
 */
function pointInTriangleExceptFirst(ax, ay, bx, by, cx, cy, px, py) {
    return !(ax === px && ay === py) && pointInTriangle(ax, ay, bx, by, cx, cy, px, py);
}

/**
 * 判断两个多边形节点之间的对角线是否有效（位于多边形内部且不产生交叉或朝向相反的扇形区域）。
 * @param {Object} a 对角线起点节点。
 * @param {Object} b 对角线终点节点。
 * @returns {boolean} 对角线有效时返回 true。
 */
function isValidDiagonal(a, b) {
    return a.next.i !== b.i && a.prev.i !== b.i && !intersectsPolygon(a, b) && // 不与多边形的其他边相交
           (locallyInside(a, b) && locallyInside(b, a) && middleInside(a, b) && // 局部可见
            (area(a.prev, a, b.prev) || area(a, b.prev, b)) || // 不产生朝向相反的扇形区域
            equals(a, b) && area(a.prev, a, a.next) > 0 && area(b.prev, b, b.next) > 0); // 零长度对角线的特殊情形
}

/**
 * 计算有向三角形面积的两倍（由叉积得到），其符号表示顶点顺序的朝向。
 * @param {Object} p 第一个顶点。
 * @param {Object} q 第二个顶点。
 * @param {Object} r 第三个顶点。
 * @returns {number} 有向面积值（未除以 2）。
 */
function area(p, q, r) {
    return (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y);
}

/**
 * 判断两个节点是否具有相同的坐标。
 * @param {Object} p1 第一个节点。
 * @param {Object} p2 第二个节点。
 * @returns {boolean} 坐标相同时返回 true。
 */
function equals(p1, p2) {
    return p1.x === p2.x && p1.y === p2.y;
}

/**
 * 判断线段 p1q1 与线段 p2q2 是否相交（包含端点接触与共线重叠）。
 * @param {Object} p1 第一条线段的起点。
 * @param {Object} q1 第一条线段的终点。
 * @param {Object} p2 第二条线段的起点。
 * @param {Object} q2 第二条线段的终点。
 * @returns {boolean} 相交时返回 true。
 */
function intersects(p1, q1, p2, q2) {
    const o1 = sign(area(p1, q1, p2));
    const o2 = sign(area(p1, q1, q2));
    const o3 = sign(area(p2, q2, p1));
    const o4 = sign(area(p2, q2, q1));

    if (o1 !== o2 && o3 !== o4) return true; // 一般情形

    if (o1 === 0 && onSegment(p1, p2, q1)) return true; // p1、q1、p2 共线且 p2 位于 p1q1 上
    if (o2 === 0 && onSegment(p1, q2, q1)) return true; // p1、q1、q2 共线且 q2 位于 p1q1 上
    if (o3 === 0 && onSegment(p2, p1, q2)) return true; // p2、q2、p1 共线且 p1 位于 p2q2 上
    if (o4 === 0 && onSegment(p2, q1, q2)) return true; // p2、q2、q1 共线且 q1 位于 p2q2 上

    return false;
}

/**
 * 对于共线点 p、q、r，判断点 q 是否落在线段 pr 上。
 * @param {Object} p 线段起点。
 * @param {Object} q 待判断的点。
 * @param {Object} r 线段终点。
 * @returns {boolean} q 位于线段 pr 上时返回 true。
 */
function onSegment(p, q, r) {
    return q.x <= Math.max(p.x, r.x) && q.x >= Math.min(p.x, r.x) && q.y <= Math.max(p.y, r.y) && q.y >= Math.min(p.y, r.y);
}

/**
 * 返回数值的符号。
 * @param {number} num 输入数值。
 * @returns {number} 正数返回 1，负数返回 -1，零返回 0。
 */
function sign(num) {
    return num > 0 ? 1 : num < 0 ? -1 : 0;
}

/**
 * 判断多边形对角线 ab 是否与环上的任意边相交。
 * @param {Object} a 对角线起点节点。
 * @param {Object} b 对角线终点节点。
 * @returns {boolean} 与任意边相交时返回 true。
 */
function intersectsPolygon(a, b) {
    let p = a;
    do {
        if (p.i !== a.i && p.next.i !== a.i && p.i !== b.i && p.next.i !== b.i &&
                intersects(p, p.next, a, b)) return true;
        p = p.next;
    } while (p !== a);

    return false;
}

/**
 * 判断从顶点 a 到顶点 b 的方向在顶点 a 附近是否位于多边形内部。
 * @param {Object} a 起始顶点节点。
 * @param {Object} b 目标顶点节点。
 * @returns {boolean} 局部位于多边形内部时返回 true。
 */
function locallyInside(a, b) {
    return area(a.prev, a, a.next) < 0 ?
        area(a, b, a.next) >= 0 && area(a, a.prev, b) >= 0 :
        area(a, b, a.prev) < 0 || area(a, a.next, b) < 0;
}

/**
 * 判断对角线 ab 的中点是否位于多边形内部。
 * @param {Object} a 顶点 a。
 * @param {Object} b 顶点 b。
 * @returns {boolean} 中点位于多边形内部时返回 true。
 */
function middleInside(a, b) {
    let p = a;
    let inside = false;
    const px = (a.x + b.x) / 2;
    const py = (a.y + b.y) / 2;
    do {
        if (((p.y > py) !== (p.next.y > py)) && p.next.y !== p.y &&
                (px < (p.next.x - p.x) * (py - p.y) / (p.next.y - p.y) + p.x))
            inside = !inside;
        p = p.next;
    } while (p !== a);

    return inside;
}

/**
 * 用桥连接两个多边形顶点：同一环时把环拆成两个环；外环与孔洞之间则合并成一个环。
 * @param {Object} a 第一个顶点节点。
 * @param {Object} b 第二个顶点节点。
 * @returns {Object} 新建的 b 侧副本节点。
 */
function splitPolygon(a, b) {
    const a2 = createNode(a.i, a.x, a.y),
        b2 = createNode(b.i, b.x, b.y),
        an = a.next,
        bp = b.prev;

    a.next = b;
    b.prev = a;

    a2.next = an;
    an.prev = a2;

    b2.next = a2;
    a2.prev = b2;

    bp.next = b2;
    b2.prev = bp;

    return b2;
}

/**
 * 创建一个节点，并可选地把它链接到已有的循环双向链表中。
 * @param {number} i 顶点索引。
 * @param {number} x 顶点 X 坐标。
 * @param {number} y 顶点 Y 坐标。
 * @param {Object} [last] 链表中用于插入的前驱节点；为空时创建自环。
 * @returns {Object} 新插入的节点。
 */
function insertNode(i, x, y, last) {
    const p = createNode(i, x, y);

    if (!last) {
        p.prev = p;
        p.next = p;

    } else {
        p.next = last.next;
        p.prev = last;
        last.next.prev = p;
        last.next = p;
    }
    return p;
}

/**
 * 从多边形环及 z 序链表中移除节点。
 * @param {Object} p 要移除的节点。
 */
function removeNode(p) {
    p.next.prev = p.prev;
    p.prev.next = p.next;

    if (p.prevZ) p.prevZ.nextZ = p.nextZ;
    if (p.nextZ) p.nextZ.prevZ = p.prevZ;
}

/**
 * 创建一个表示多边形顶点的链表节点。
 * @param {number} i 顶点在坐标数组中的索引。
 * @param {number} x 顶点 X 坐标。
 * @param {number} y 顶点 Y 坐标。
 * @returns {Object} 新建的节点对象。
 */
function createNode(i, x, y) {
    return {
        /** 顶点在坐标数组中的索引。 */
        i,
        /** 顶点的 X 坐标。 */
        x,
        /** 顶点的 Y 坐标。 */
        y,
        /** 多边形环中的前驱节点。 */
        prev: null,
        /** 多边形环中的后继节点。 */
        next: null,
        /** z 序曲线值。 */
        z: 0,
        /** z 序链表中的前驱节点。 */
        prevZ: null,
        /** z 序链表中的后继节点。 */
        nextZ: null,
        /** 是否为 Steiner 点。 */
        steiner: false
    };
}

/**
 * 计算多边形面积与其三角剖分面积之间的相对偏差，用于校验三角剖分的正确性。
 * @param {ArrayLike<number>} data 顶点坐标数组。
 * @param {ArrayLike<number>} holeIndices 孔洞起始索引数组（可为空）。
 * @param {number} dim 每个顶点的坐标分量数。
 * @param {number[]} triangles 三角形顶点索引数组。
 * @returns {number} 相对面积偏差（0 表示面积完全一致）。
 */
export function deviation(data, holeIndices, dim, triangles) {
    const hasHoles = holeIndices && holeIndices.length;
    const outerLen = hasHoles ? holeIndices[0] * dim : data.length;

    let polygonArea = Math.abs(signedArea(data, 0, outerLen, dim));
    if (hasHoles) {
        for (let i = 0, len = holeIndices.length; i < len; i++) {
            const start = holeIndices[i] * dim;
            const end = i < len - 1 ? holeIndices[i + 1] * dim : data.length;
            polygonArea -= Math.abs(signedArea(data, start, end, dim));
        }
    }

    let trianglesArea = 0;
    for (let i = 0; i < triangles.length; i += 3) {
        const a = triangles[i] * dim;
        const b = triangles[i + 1] * dim;
        const c = triangles[i + 2] * dim;
        trianglesArea += Math.abs(
            (data[a] - data[c]) * (data[b + 1] - data[a + 1]) -
            (data[a] - data[b]) * (data[c + 1] - data[a + 1]));
    }

    return polygonArea === 0 && trianglesArea === 0 ? 0 :
        Math.abs((trianglesArea - polygonArea) / polygonArea);
}

/**
 * 计算由 `data[start, end)` 构成的环的有向面积值（未除以 2）。
 * @param {ArrayLike<number>} data 顶点坐标数组。
 * @param {number} start 起始偏移。
 * @param {number} end 结束偏移（不含）。
 * @param {number} dim 每个顶点的坐标分量数。
 * @returns {number} 有向面积值。
 */
function signedArea(data, start, end, dim) {
    let sum = 0;
    for (let i = start, j = end - dim; i < end; i += dim) {
        sum += (data[j] - data[i]) * (data[i + 1] + data[j + 1]);
        j = i;
    }
    return sum;
}

/**
 * 把 GeoJSON 风格的多维数组多边形（环数组）展平为 earcut 接受的一维坐标与孔洞索引。
 * @param {Array<Array<Array<number>>>} data 三层嵌套的多边形数据：环 → 点 → 坐标分量。
 * @returns {Object} 展平后的对象，包含 `vertices`（坐标数组）、`holes`（孔洞起始索引）与 `dimensions`（维度数）。
 */
export function flatten(data) {
    const vertices = [];
    const holes = [];
    const dimensions = data[0][0].length;
    let holeIndex = 0;
    let prevLen = 0;

    for (const ring of data) {
        for (const p of ring) {
            for (let d = 0; d < dimensions; d++) vertices.push(p[d]);
        }
        if (prevLen) {
            holeIndex += prevLen;
            holes.push(holeIndex);
        }
        prevLen = ring.length;
    }
    return {vertices, holes, dimensions};
}
