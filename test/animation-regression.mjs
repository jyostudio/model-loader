/**
 * AnimationSampler 回归测试：通道回落、非有限输入防护、插值/wrap/四元数语义与每帧分配基准。
 * 运行：node --expose-gc test/animation-regression.mjs
 */
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import { AnimationSampler, Matrix, Quaternion } from '../dist/index.js';

const EPS = 1e-4;
const TIME_ERROR = /AnimationSampler: time 必须为有限数值/;

function close(actual, expected, epsilon = EPS, label = '') {
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`);
}

function arrayClose(actual, expected, epsilon = EPS, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < expected.length; i++) {
    close(actual[i], expected[i], epsilon, `${label}[${i}]`);
  }
}

function assertFiniteMatrix(matrix, label = '') {
  assert.ok(matrix instanceof Matrix, `${label}: expected Matrix instance`);
  assert.equal(matrix.values.length, 16, `${label}: matrix length`);
  for (let i = 0; i < 16; i++) {
    assert.ok(Number.isFinite(matrix.values[i]), `${label}[${i}] non-finite: ${matrix.values[i]}`);
  }
}

function normalize4(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len <= 1e-20) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

function expectedTRS(t, q, s) {
  const scale = Matrix.createScale(s[0], s[1], s[2]);
  const nq = normalize4(q);
  const rotation = Matrix.createFromQuaternion(new Quaternion(nq[0], nq[1], nq[2], nq[3]));
  const translation = Matrix.createTranslation(t[0], t[1], t[2]);
  return Matrix.multiply(Matrix.multiply(scale, rotation), translation);
}

function assertMatrixClose(actual, expected, epsilon = EPS, label = '') {
  assertFiniteMatrix(actual, label);
  const exp = expected instanceof Matrix ? expected.values : expected;
  arrayClose(actual.values, exp, epsilon, label);
}

function channel(times, values, componentCount, interpolation = 'LINEAR') {
  return {
    times: new Float32Array(times),
    values: new Float32Array(values),
    componentCount,
    interpolation
  };
}

function expectRangeError(fn, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RangeError, `${label}: expected RangeError, got ${error?.constructor?.name}`);
    assert.match(error.message, TIME_ERROR, `${label}: unexpected message`);
    return true;
  }, label);
}

// ---------------------------------------------------------------------------
// 1. 公共 API / getters / 旧 LINEAR keyframes 兼容
// ---------------------------------------------------------------------------
{
  const key = (boneIndex, time, x) => {
    const m = Matrix.createTranslation(x, 0, 0);
    return { boneIndex, time, transform: m.values };
  };
  const clip = {
    name: 'LegacyWalk',
    duration: 2,
    keyframes: [key(0, 0, 0), key(0, 1, 10), key(0, 2, 20)]
  };
  const sampler = new AnimationSampler(clip, 2);
  assert.equal(sampler.name, 'LegacyWalk');
  assert.equal(sampler.duration, 2);
  assert.ok(sampler.pool);
  assert.ok(sampler.vector3PoolRef);
  assert.ok(sampler.quaternionPoolRef);
  assert.equal(typeof sampler.pool.release, 'function');
  assert.equal(typeof sampler.clearCache, 'function');

  const half = sampler.sample(0.5, false);
  assert.deepEqual([...half.keys()], [0, 1]);
  close(half.get(0).m41, 5, EPS, 'legacy keyframes t=0.5');
  close(half.get(1).m41, 0, EPS, 'missing bone identity translation');
  assert.equal(half.get(1).m11, 1);
  close(sampler.sample(1.5, false).get(0).m41, 15, EPS, 'legacy keyframes t=1.5');
  close(sampler.sample(-1, false).get(0).m41, 0, EPS, 'legacy clamp start');
  close(sampler.sample(3, false).get(0).m41, 20, EPS, 'legacy clamp end');
  close(sampler.sample(2.5, true).get(0).m41, 5, EPS, 'legacy loop wrap 2.5 -> 0.5');
  close(sampler.sample(-0.5, true).get(0).m41, 15, EPS, 'legacy loop wrap -0.5 -> 1.5');

  // 返回 Matrix 实例可归还池，且归还后的再次采样仍正确。
  for (const matrix of half.values()) sampler.pool.release(matrix);
  close(sampler.sample(0.5, false).get(0).m41, 5, EPS, 'sample after pool release');
  sampler.clearCache();
  close(sampler.sample(0.5, false).get(0).m41, 5, EPS, 'sample after clearCache');

  // 非有限关键帧矩阵回退为单位矩阵，输出保持有限。
  const badClip = {
    name: 'BadKey',
    duration: 1,
    keyframes: [{ boneIndex: 0, time: 0, transform: new Float32Array(16).fill(NaN) }]
  };
  const badM = new AnimationSampler(badClip, 1).sample(0, false).get(0);
  assertFiniteMatrix(badM, 'non-finite keyframe transform');
  assert.equal(badM.m11, 1);
  assert.equal(badM.m41, 0);

  // 单 keyframe 的 Matrix 实例保持原有直接返回语义（有限时）。
  const singleMatrix = Matrix.createTranslation(3, 4, 5);
  const singleSampler = new AnimationSampler({
    name: 'Single',
    duration: 1,
    keyframes: [{ boneIndex: 0, time: 0, transform: singleMatrix }]
  }, 1);
  assert.equal(singleSampler.sample(0.25, false).get(0), singleMatrix, 'single finite Matrix keyframe identity preserved');
}

// ---------------------------------------------------------------------------
// 2. 空通道 / 缺失通道回落 rest（bone & node）
// ---------------------------------------------------------------------------
{
  const qz90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const clip = {
    name: 'EmptyChannels',
    duration: 1,
    keyframes: [],
    boneTracks: [{
      boneIndex: 0,
      restTranslation: [1, 2, 3],
      restRotation: qz90,
      restScale: [2, 3, 4],
      translation: channel([], [], 3, 'LINEAR'),
      rotation: channel([0], [0, 0, 0], 4, 'CUBICSPLINE'),
      scale: channel([0, 1], [0, 0, 0, 0, 0, 0], 0, 'LINEAR')
    }],
    nodeTracks: [{
      nodeIndex: 0,
      restTranslation: [4, 5, 6],
      translation: channel([], [], 3, 'STEP'),
      rotation: channel([], [], 4, 'LINEAR'),
      scale: channel([], [], 3, 'CUBICSPLINE')
    }]
  };
  const sampler = new AnimationSampler(clip, 1);
  const bone = sampler.sample(0.5, false).get(0);
  assertMatrixClose(bone, expectedTRS([1, 2, 3], qz90, [2, 3, 4]), EPS, 'empty bone channels fallback rest');
  const node = sampler.sampleNode(0, 0.5, false);
  assertMatrixClose(node, expectedTRS([4, 5, 6], [0, 0, 0, 1], [1, 1, 1]), EPS, 'empty node channels fallback rest');

  // 无 rest 且无有效通道 -> 默认 [0,0,0] / identity / [1,1,1]。
  const defaultsClip = {
    name: 'Defaults',
    duration: 1,
    keyframes: [],
    boneTracks: [{ boneIndex: 0, translation: channel([], [], 3), rotation: channel([], [], 4), scale: channel([], [], 3) }],
    nodeTracks: [{ nodeIndex: 0, restTranslation: [7, 8, 9], translation: channel([], [], 3) }]
  };
  const defaultsSampler = new AnimationSampler(defaultsClip, 1);
  assertMatrixClose(defaultsSampler.sample(0.2, false).get(0), expectedTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'missing rest defaults');
  assertMatrixClose(defaultsSampler.sampleNode(0, 0.2, false), expectedTRS([7, 8, 9], [0, 0, 0, 1], [1, 1, 1]), EPS, 'node rest + default rotation/scale');

  // 有效单帧通道不被误判为空通道。
  const validClip = {
    name: 'ValidSingle',
    duration: 1,
    keyframes: [],
    nodeTracks: [{ nodeIndex: 0, restTranslation: [99, 99, 99], translation: channel([0], [7, 8, 9], 3, 'STEP') }]
  };
  assertMatrixClose(new AnimationSampler(validClip, 0).sampleNode(0, 0.5, false), expectedTRS([7, 8, 9], [0, 0, 0, 1], [1, 1, 1]), EPS, 'valid single-key channel');
}

// ---------------------------------------------------------------------------
// 3. 无效通道（长度不足 / componentCount 无效 / 时间乱序 / 未知插值）回落
// ---------------------------------------------------------------------------
{
  const cases = [
    ['linear values short', { translation: channel([0, 1], [1, 2, 3, 4, 5], 3, 'LINEAR') }],
    ['cubic values short', { translation: channel([0, 1], [1, 2, 3, 4, 5, 6], 3, 'CUBICSPLINE') }],
    ['componentCount zero', { scale: channel([0, 1], [], 0, 'LINEAR') }],
    ['componentCount negative', { scale: channel([0, 1], [1, 1, 1, 2, 2, 2], -3, 'LINEAR') }],
    ['componentCount NaN', { scale: channel([0, 1], [1, 1, 1, 2, 2, 2], NaN, 'LINEAR') }],
    ['componentCount fractional', { scale: channel([0, 1], [1, 1, 1, 2, 2, 2], 1.5, 'LINEAR') }],
    ['rotation componentCount mismatch', { rotation: channel([0, 1], [0, 0, 0, 1, 0, 0, 0, 1], 3, 'LINEAR') }],
    ['times unsorted', { translation: channel([1, 0], [1, 1, 1, 2, 2, 2], 3, 'LINEAR') }],
    ['empty times with values', { translation: channel([], [1, 1, 1], 3, 'LINEAR') }],
    ['missing values', { translation: { times: new Float32Array([0, 1]), componentCount: 3, interpolation: 'LINEAR' } }]
  ];
  for (const [label, channels] of cases) {
    const clip = {
      name: label,
      duration: 1,
      keyframes: [],
      boneTracks: [{
        boneIndex: 0,
        restTranslation: [11, 12, 13],
        restRotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        restScale: [2, 3, 4],
        ...channels
      }],
      nodeTracks: [{ nodeIndex: 0, restTranslation: [21, 22, 23], ...channels }]
    };
    const sampler = new AnimationSampler(clip, 1);
    assertMatrixClose(sampler.sample(0.5, false).get(0), expectedTRS([11, 12, 13], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [2, 3, 4]), EPS, `${label} bone fallback`);
    assertMatrixClose(sampler.sampleNode(0, 0.5, false), expectedTRS([21, 22, 23], [0, 0, 0, 1], [1, 1, 1]), EPS, `${label} node fallback`);
  }

  // 长度恰好足够或更长的有效通道正常工作。
  const exact = new AnimationSampler({
    name: 'Exact',
    duration: 1,
    keyframes: [],
    nodeTracks: [{ nodeIndex: 0, translation: channel([0, 1], [0, 0, 0, 10, 0, 0, 999, 999, 999], 3, 'LINEAR') }]
  }, 0);
  close(exact.sampleNode(0, 0.25, false).m41, 2.5, EPS, 'exact/longer values valid channel');

  // 与旧实现兼容：未知或缺失的 interpolation 标记按 LINEAR 求值。
  for (const interpolation of ['BEZIER', undefined]) {
    const linearFallback = new AnimationSampler({
      name: 'UnknownInterp',
      duration: 1,
      keyframes: [],
      nodeTracks: [{
        nodeIndex: 0,
        translation: { times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 10, 0, 0]), componentCount: 3, interpolation }
      }]
    }, 0);
    close(linearFallback.sampleNode(0, 0.25, false).m41, 2.5, EPS, `interpolation=${String(interpolation)} treated as LINEAR`);
  }
}

// ---------------------------------------------------------------------------
// 4. 通道含非有限值：整条通道视为无效并回落 rest / keyframes
// ---------------------------------------------------------------------------
{
  const clip = {
    name: 'NonFiniteValues',
    duration: 1,
    keyframes: [],
    boneTracks: [
      {
        boneIndex: 0,
        restTranslation: [3, 4, 5],
        translation: channel([0, 0.5, 1], [1, 1, 1, NaN, 2, 2, 3, 3, 3], 3, 'LINEAR')
      },
      {
        boneIndex: 1,
        restRotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        rotation: channel([0, 1], [0, 0, 0, 1, Infinity, 0, 0, 1], 4, 'LINEAR')
      },
      {
        boneIndex: 2,
        restScale: [2, 3, 4],
        scale: channel([0, 1], [0, 0, 0, 1, 1, 1, 0, 0, 0, -1, -1, NaN, 0, 0, 0], 3, 'CUBICSPLINE')
      },
      {
        boneIndex: 3,
        restTranslation: [9, 8, 7],
        restRotation: [0, 0, 0, 1],
        translation: { times: new Float32Array([0, NaN]), values: new Float32Array([1, 1, 1, 2, 2, 2]), componentCount: 3, interpolation: 'LINEAR' }
      }
    ],
    nodeTracks: [{
      nodeIndex: 0,
      restTranslation: [6, 7, 8],
      translation: channel([0, 1], [1, 1, 1, Infinity, 2, 2], 3, 'STEP')
    }]
  };
  const sampler = new AnimationSampler(clip, 4);
  const result = sampler.sample(0.5, false);
  assertMatrixClose(result.get(0), expectedTRS([3, 4, 5], [0, 0, 0, 1], [1, 1, 1]), EPS, 'NaN translation falls back rest');
  assertMatrixClose(result.get(1), expectedTRS([0, 0, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [1, 1, 1]), EPS, 'Infinity rotation falls back rest');
  assertMatrixClose(result.get(2), expectedTRS([0, 0, 0], [0, 0, 0, 1], [2, 3, 4]), EPS, 'NaN cubic tangent falls back rest');
  assertMatrixClose(result.get(3), expectedTRS([9, 8, 7], [0, 0, 0, 1], [1, 1, 1]), EPS, 'NaN time falls back rest');
  assertMatrixClose(sampler.sampleNode(0, 0.5, false), expectedTRS([6, 7, 8], [0, 0, 0, 1], [1, 1, 1]), EPS, 'node Infinity value falls back rest');

  // 非有限权重通道回落 keyframes 线性逻辑。
  const morphSampler = new AnimationSampler({ name: 'MorphFallback', duration: 1, keyframes: [] }, 0);
  const morphTrack = {
    keyframes: [{ time: 0, weight: 0.2 }, { time: 1, weight: 0.8 }],
    channelData: channel([0, 1], [0, NaN], 1, 'LINEAR')
  };
  close(morphSampler.sampleMorphWeight(morphTrack, 0.25, false), 0.35, 1e-5, 'non-finite morph channel falls back keyframes');
  const morphBadTimes = {
    keyframes: [{ time: 0, weight: 0.2 }, { time: 1, weight: 0.8 }],
    channelData: { times: new Float32Array([0, Infinity]), values: new Float32Array([0, 1]), componentCount: 1, interpolation: 'LINEAR' }
  };
  close(morphSampler.sampleMorphWeight(morphBadTimes, 0.5, false), 0.5, 1e-5, 'Infinity morph time falls back keyframes');
}

// ---------------------------------------------------------------------------
// 5. rest 非有限分量回退默认值、零长度四元数归一化
// ---------------------------------------------------------------------------
{
  const clip = {
    name: 'BadRest',
    duration: 1,
    keyframes: [],
    boneTracks: [{
      boneIndex: 0,
      restTranslation: [Infinity, 5, NaN],
      restRotation: [NaN, 0, Infinity, 2],
      restScale: [NaN, 3, -Infinity]
    }],
    nodeTracks: [
      {
        nodeIndex: 0,
        restRotation: [0, 0, 0, 0],
        restScale: [Infinity, Infinity, NaN]
      },
      {
        nodeIndex: 1,
        restTranslation: [Infinity, -Infinity, NaN],
        restRotation: [0, 0, Number.MAX_VALUE, Number.MAX_VALUE]
      }
    ]
  };
  const sampler = new AnimationSampler(clip, 1);
  assertMatrixClose(sampler.sample(0.25, false).get(0), expectedTRS([0, 5, 0], [0, 0, 0, 1], [1, 3, 1]), EPS, 'non-finite rest components');
  assertMatrixClose(sampler.sampleNode(0, 0.25, false), expectedTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'zero quaternion rest -> identity');
  const node1 = sampler.sampleNode(1, 0.25, false);
  assertFiniteMatrix(node1, 'huge quaternion rest finite');
  assertMatrixClose(node1, expectedTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'overflowing quaternion rest -> identity');

  // 较短 rest 数组缺失分量使用默认值。
  const shortRest = new AnimationSampler({
    name: 'ShortRest',
    duration: 1,
    keyframes: [],
    nodeTracks: [{ nodeIndex: 0, restTranslation: [2], restRotation: [0, 0, Math.SQRT1_2], restScale: [5, 6] }]
  }, 0);
  // restRotation 只有 3 个分量：缺失的 w 使用默认值 1，再整体归一化。
  assertMatrixClose(shortRest.sampleNode(0, 0.5, false), expectedTRS([2, 0, 0], [0, 0, Math.SQRT1_2, 1], [5, 6, 1]), EPS, 'short rest arrays defaults');
}

// ---------------------------------------------------------------------------
// 6. 非有限 time 抛明确 RangeError；有限边界时间正常
// ---------------------------------------------------------------------------
{
  const morphTrack = {
    keyframes: [{ time: 0, weight: 0 }, { time: 1, weight: 1 }],
    channelData: channel([0, 1], [0, 1], 1, 'LINEAR')
  };
  const clip = {
    name: 'TimeGuard',
    duration: 1,
    keyframes: [],
    boneTracks: [{
      boneIndex: 0,
      restTranslation: [1, 2, 3],
      translation: channel([0, 1], [0, 0, 0, 10, 0, 0], 3, 'LINEAR')
    }],
    nodeTracks: [{ nodeIndex: 0, translation: channel([0, 1], [0, 0, 0, 10, 0, 0], 3, 'LINEAR') }]
  };
  const sampler = new AnimationSampler(clip, 1);
  for (const bad of [NaN, Infinity, -Infinity]) {
    expectRangeError(() => sampler.sample(bad), `sample(${bad})`);
    expectRangeError(() => sampler.sampleNode(0, bad), `sampleNode(${bad})`);
    expectRangeError(() => sampler.sampleNode(12345, bad), `sampleNode(missing, ${bad})`);
    expectRangeError(() => sampler.sampleAllNodes(bad), `sampleAllNodes(${bad})`);
    expectRangeError(() => sampler.sampleMorphWeight(morphTrack, bad), `sampleMorphWeight(${bad})`);
  }
  assert.equal(sampler.sampleNode(12345, 0.5, false), undefined, 'missing node returns undefined for finite time');

  for (const good of [-1, 0, 0.5, 1, 2]) {
    for (const loop of [true, false]) {
      assertFiniteMatrix(sampler.sample(good, loop).get(0), `sample(${good}, loop=${loop})`);
      assertFiniteMatrix(sampler.sampleNode(0, good, loop), `sampleNode(${good}, loop=${loop})`);
      const all = sampler.sampleAllNodes(good, loop);
      assertFiniteMatrix(all.get(0), `sampleAllNodes(${good}, loop=${loop})`);
      assert.ok(Number.isFinite(sampler.sampleMorphWeight(morphTrack, good, loop)), `morph(${good}, loop=${loop})`);
    }
  }
  close(sampler.sample(0, false).get(0).m41, 0, EPS, 'finite time 0');
  close(sampler.sample(1, false).get(0).m41, 10, EPS, 'finite time duration');
}

// ---------------------------------------------------------------------------
// 7. LINEAR / STEP / CUBICSPLINE 中间时刻、wrap、重复时间
// ---------------------------------------------------------------------------
{
  const qz90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const clip = {
    name: 'Interpolation',
    duration: 1,
    keyframes: [],
    nodeTracks: [
      {
        nodeIndex: 0,
        translation: channel([0, 0.5, 1], [0, 0, 0, 4, 0, 0, 8, 0, 0], 3, 'STEP'),
        scale: channel([0, 0.5, 1], [1, 1, 1, 2, 2, 2, 3, 3, 3], 3, 'STEP')
      },
      {
        nodeIndex: 1,
        translation: channel([0, 1], [0, 0, 0, 10, 0, 0], 3, 'LINEAR')
      },
      {
        nodeIndex: 2,
        translation: channel([0, 1], [
          0, 0, 0, 1, 2, 1, 2, 0, 0,
          -4, 0, 0, 5, 4, 1, 0, 0, 0
        ], 3, 'CUBICSPLINE')
      },
      {
        nodeIndex: 3,
        translation: channel([0.25, 0.75], [0, 0, 0, 10, 0, 0], 3, 'LINEAR')
      },
      {
        nodeIndex: 4,
        translation: channel([0.25, 0.75], [
          0, 0, 0, 0, 0, 0, 0, 0, 0,
          0, 0, 0, 4, 0, 0, 0, 0, 0
        ], 3, 'CUBICSPLINE')
      },
      {
        nodeIndex: 5,
        translation: channel([0, 1], [0, 0, 0, 10, 0, 0], 3, 'LINEAR')
      }
    ],
    boneTracks: [{
      boneIndex: 0,
      translation: channel([0, 1], [0, 0, 0, 10, 0, 0], 3, 'LINEAR'),
      rotation: channel([0, 1], [0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 4, 'LINEAR')
    }]
  };
  const sampler = new AnimationSampler(clip, 1);

  // STEP 保持前一关键帧；非循环尾部钳制到最后一帧。
  close(sampler.sampleNode(0, 0.25, false).m41, 0, 1e-5, 'STEP holds key0 at 0.25');
  close(sampler.sampleNode(0, 0.5, false).m41, 4, 1e-5, 'STEP key1 at 0.5');
  close(sampler.sampleNode(0, 0.75, false).m41, 4, 1e-5, 'STEP holds key1 at 0.75');
  close(sampler.sampleNode(0, 0.25, false).m11, 1, 1e-5, 'STEP scale key0');
  close(sampler.sampleNode(0, 0.75, false).m11, 2, 1e-5, 'STEP scale key1');
  close(sampler.sampleNode(0, 0, true).m11, 1, 1e-5, 'STEP wrap t=0 first key');
  close(sampler.sampleNode(0, 1, true).m11, 1, 1e-5, 'STEP wrap t=duration first key');
  close(sampler.sampleNode(0, 1, false).m11, 3, 1e-5, 'STEP non-loop end last key');
  close(sampler.sampleNode(0, 9, false).m11, 3, 1e-5, 'STEP non-loop beyond end');

  // LINEAR 中间值与循环 wrap（含负时间）。
  close(sampler.sampleNode(1, 0.25, false).m41, 2.5, EPS, 'LINEAR t=0.25');
  close(sampler.sampleNode(1, 0.25, true).m41, 2.5, EPS, 'LINEAR loop t=0.25');
  close(sampler.sampleNode(1, 1.25, true).m41, 2.5, EPS, 'LINEAR loop wrap 1.25');
  close(sampler.sampleNode(1, -0.25, true).m41, 7.5, EPS, 'LINEAR loop negative time');
  close(sampler.sampleNode(1, 1.25, false).m41, 10, EPS, 'LINEAR non-loop clamp end');
  close(sampler.sample(0.5, false).get(0).m41, 5, EPS, 'LINEAR bone at 0.5');
  close(sampler.sample(0.5, false).get(0).m11, Math.SQRT1_2, EPS, 'LINEAR rotation mid 45deg');

  // CUBICSPLINE Hermite 数值（glTF 精确轨道同款）。
  const cubic25 = sampler.sampleNode(2, 0.25, false);
  close(cubic25.m41, 2.09375, EPS, 'CUBIC translation x at 0.25');
  close(cubic25.m42, 2.3125, EPS, 'CUBIC translation y at 0.25');
  close(cubic25.m43, 1, EPS, 'CUBIC translation z at 0.25');
  close(sampler.sampleNode(2, 0.5, false).m41, 3.75, EPS, 'CUBIC translation x at 0.5');
  close(sampler.sampleNode(2, 0, false).m41, 1, EPS, 'CUBIC start value');
  close(sampler.sampleNode(2, 1, false).m41, 5, EPS, 'CUBIC end value');

  // 首帧晚于 0 / 末帧早于 duration 时的 wrap 区间：LINEAR 与 CUBICSPLINE。
  close(sampler.sampleNode(3, 0.9, true).m41, 7, EPS, 'LINEAR wrap segment at 0.9');
  close(sampler.sampleNode(3, 1.1, true).m41, 3, EPS, 'LINEAR wrap segment at 1.1');
  close(sampler.sampleNode(3, 1.25, true).m41, 0, EPS, 'LINEAR wrap reaches first key');
  close(sampler.sampleNode(3, 0.9, false).m41, 10, EPS, 'LINEAR non-loop clamp last');
  close(sampler.sampleNode(4, 0.9, true).m41, 3.136, EPS, 'CUBIC wrap segment at 0.9');
  close(sampler.sampleNode(4, 0.9, false).m41, 4, EPS, 'CUBIC non-loop clamp last');
  close(sampler.sampleNode(4, 0, true).m41, 2, EPS, 'CUBIC pre-first wraps halfway');
  close(sampler.sampleNode(4, 0.25, true).m41, 0, EPS, 'CUBIC wrap reaches first key at 0.25');

  // 重复时间：接受非递减，输出有限且落在某个关键帧值上。
  const dupSampler = new AnimationSampler({
    name: 'Dup',
    duration: 1,
    keyframes: [],
    nodeTracks: [{
      nodeIndex: 0,
      translation: channel([0, 0.5, 0.5, 1], [0, 0, 0, 2, 0, 0, 4, 0, 0, 6, 0, 0], 3, 'LINEAR')
    }]
  }, 0);
  close(dupSampler.sampleNode(0, 0.25, false).m41, 1, 1e-5, 'duplicate time at 0.25');
  close(dupSampler.sampleNode(0, 0.75, false).m41, 5, 1e-5, 'duplicate time at 0.75');
  const dupMid = dupSampler.sampleNode(0, 0.5, false).m41;
  assert.ok(Number.isFinite(dupMid), 'duplicate time exact sample finite');
  assert.ok(Math.abs(dupMid - 2) <= 1e-5 || Math.abs(dupMid - 4) <= 1e-5, `duplicate time exact picks key value, got ${dupMid}`);
  // 重复时间下 STEP 也保持有限。
  const dupStep = new AnimationSampler({
    name: 'DupStep',
    duration: 1,
    keyframes: [],
    nodeTracks: [{
      nodeIndex: 0,
      translation: channel([0, 0.5, 0.5, 1], [0, 0, 0, 2, 0, 0, 4, 0, 0, 6, 0, 0], 3, 'STEP')
    }]
  }, 0);
  assertFiniteMatrix(dupStep.sampleNode(0, 0.5, false), 'duplicate time STEP finite');
}

// ---------------------------------------------------------------------------
// 8. 四元数归一化、最短弧 slerp、零长度四元数、CUBIC 旋转归一化
// ---------------------------------------------------------------------------
{
  const z45 = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
  const z90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const clip = {
    name: 'Quaternions',
    duration: 1,
    keyframes: [],
    nodeTracks: [
      {
        nodeIndex: 0,
        // 与 z90 等价但取反的四元数，验证最短弧（dot<0 翻转）。
        rotation: channel([0, 1], [0, 0, 0, 1, 0, 0, -Math.SQRT1_2, -Math.SQRT1_2], 4, 'LINEAR')
      },
      {
        nodeIndex: 1,
        // 零长度关键帧归一化为 identity，再与 z90 slerp。
        rotation: channel([0, 1], [0, 0, 0, 0, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 4, 'LINEAR')
      },
      {
        nodeIndex: 2,
        // STEP 关键帧非单位四元数归一化；零长度回退 identity。
        rotation: channel([0, 0.5, 1], [0, 0, 0, 0, 0, 0, 2, 2, 0, 0, 2, 0], 4, 'STEP')
      },
      {
        nodeIndex: 3,
        // CUBICSPLINE 旋转：Hermite 输出后归一化。
        rotation: channel([0, 1], [
          0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0,
          0, 0, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0
        ], 4, 'CUBICSPLINE')
      }
    ]
  };
  const sampler = new AnimationSampler(clip, 0);

  const shortest = sampler.sampleNode(0, 0.5, false);
  assertMatrixClose(shortest, expectedTRS([0, 0, 0], z45, [1, 1, 1]), EPS, 'slerp shortest arc at 0.5');
  close(shortest.m11, Math.cos(Math.PI / 4), EPS, 'shortest arc m11');
  close(shortest.m12, Math.sin(Math.PI / 4), EPS, 'shortest arc m12 positive');

  const zeroKey = sampler.sampleNode(1, 0.5, false);
  assertMatrixClose(zeroKey, expectedTRS([0, 0, 0], z45, [1, 1, 1]), EPS, 'zero-length quaternion -> identity slerp');

  assertMatrixClose(sampler.sampleNode(2, 0.25, false), expectedTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'STEP zero quaternion identity');
  assertMatrixClose(sampler.sampleNode(2, 0.5, false), expectedTRS([0, 0, 0], z90, [1, 1, 1]), EPS, 'STEP non-unit quaternion normalized');
  assertMatrixClose(sampler.sampleNode(2, 0.75, false), expectedTRS([0, 0, 0], z90, [1, 1, 1]), EPS, 'STEP normalized holds key1');

  const cubic25 = sampler.sampleNode(3, 0.25, false);
  const q25expected = normalize4([0, 0, 0.3125, 2]);
  assertMatrixClose(cubic25, expectedTRS([0, 0, 0], q25expected, [1, 1, 1]), EPS, 'CUBIC non-unit quaternion normalized at 0.25');
  assertFiniteMatrix(sampler.sampleNode(3, 0.5, false), 'CUBIC rotation at 0.5 finite');
  const q50 = normalize4([0, 0, 1, 2]);
  assertMatrixClose(sampler.sampleNode(3, 0.5, false), expectedTRS([0, 0, 0], q50, [1, 1, 1]), EPS, 'CUBIC quaternion at 0.5');
}

// ---------------------------------------------------------------------------
// 9. sampleAllNodes / sampleMorphWeight（channelData 与 keyframes 回落）
// ---------------------------------------------------------------------------
{
  const clip = {
    name: 'NodesAndMorph',
    duration: 1,
    keyframes: [],
    nodeTracks: [
      { nodeIndex: 0, restTranslation: [1, 0, 0] },
      { nodeIndex: 2, restTranslation: [2, 0, 0], translation: channel([0, 1], [0, 0, 0, 4, 0, 0], 3, 'LINEAR') },
      { nodeIndex: 5, restRotation: [0, 0, 0, 0] }
    ]
  };
  const sampler = new AnimationSampler(clip, 0);
  const all = sampler.sampleAllNodes(0.5, false);
  assert.deepEqual([...all.keys()].sort((a, b) => a - b), [0, 2, 5]);
  assertMatrixClose(all.get(0), expectedTRS([1, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'sampleAllNodes node0');
  assertMatrixClose(all.get(2), sampler.sampleNode(2, 0.5, false), EPS, 'sampleAllNodes node2 matches sampleNode');
  close(all.get(2).m41, 2, EPS, 'sampleAllNodes node2 interpolation');
  assertMatrixClose(all.get(5), expectedTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), EPS, 'sampleAllNodes zero quaternion node');
  assert.equal(sampler.sampleNode(1, 0.5, false), undefined, 'sampleNode absent node');
  close(sampler.sampleAllNodes(1.5, true).get(2).m41, 2, EPS, 'sampleAllNodes loop wrap');

  // keyframes 线性回落（无 channelData）。
  const linearTrack = { keyframes: [{ time: 0, weight: 0.2 }, { time: 1, weight: 0.8 }] };
  close(sampler.sampleMorphWeight(linearTrack, 0.25, false), 0.35, 1e-6, 'morph keyframes linear 0.25');
  close(sampler.sampleMorphWeight(linearTrack, -1, false), 0.2, 1e-6, 'morph keyframes clamp low');
  close(sampler.sampleMorphWeight(linearTrack, 2, false), 0.8, 1e-6, 'morph keyframes clamp high');
  close(sampler.sampleMorphWeight({ keyframes: [{ time: 0.5, weight: 0.6 }] }, 0, false), 0.6, 1e-6, 'morph single keyframe');
  close(sampler.sampleMorphWeight({ keyframes: [] }, 0.5, false), 0, 1e-6, 'morph empty keyframes');
  close(sampler.sampleMorphWeight({ keyframes: [{ time: 0, weight: 0.3 }, { time: 0, weight: 0.9 }] }, 0, false), 0.3, 1e-6, 'morph duplicate time dt=0 finite');
  close(sampler.sampleMorphWeight({ keyframes: [{ time: 0, weight: NaN }, { time: 1, weight: 0.8 }] }, 0.25, false), 0.2, 1e-6, 'morph non-finite key weight sanitized');

  // 空 / 无效 channelData 回落 keyframes。
  close(sampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([], [], 1, 'LINEAR') }, 0.25, false), 0.35, 1e-6, 'morph empty channelData fallback keyframes');
  close(sampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 1], NaN, 'LINEAR') }, 0.25, false), 0.35, 1e-6, 'morph invalid componentCount fallback keyframes');
  close(sampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 1, 0], 1, 'CUBICSPLINE') }, 0.25, false), 0.35, 1e-6, 'morph short cubic values fallback keyframes');
  close(sampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 1], 2, 'LINEAR') }, 0.25, false), 0.35, 1e-6, 'morph multi-component channel invalid fallback keyframes');

  // 有效 channelData：LINEAR / STEP / CUBICSPLINE。
  const morphSampler = new AnimationSampler({ name: 'Morph', duration: 1, keyframes: [] }, 0);
  close(morphSampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 1], 1, 'LINEAR') }, 0.25, false), 0.25, 1e-6, 'morph LINEAR channelData');
  close(morphSampler.sampleMorphWeight({ keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 1], 1, 'LINEAR') }, 1.25, true), 0.25, 1e-6, 'morph LINEAR channelData wrap');
  const stepTrack = { keyframes: linearTrack.keyframes, channelData: channel([0, 0.5, 1], [1, 1, 0], 1, 'STEP') };
  close(morphSampler.sampleMorphWeight(stepTrack, 0, true), 1, 1e-6, 'morph STEP t=0');
  close(morphSampler.sampleMorphWeight(stepTrack, 0.25, true), 1, 1e-6, 'morph STEP hold key0');
  close(morphSampler.sampleMorphWeight(stepTrack, 0.5, false), 1, 1e-6, 'morph STEP key1');
  close(morphSampler.sampleMorphWeight(stepTrack, 0.75, false), 1, 1e-6, 'morph STEP hold key1');
  close(morphSampler.sampleMorphWeight(stepTrack, 1, true), 1, 1e-6, 'morph STEP wrap duration -> first key');
  close(morphSampler.sampleMorphWeight(stepTrack, 1, false), 0, 1e-6, 'morph STEP non-loop end -> last key');
  const cubicMorph = { keyframes: linearTrack.keyframes, channelData: channel([0, 1], [0, 0, 2, 0, 1, 0], 1, 'CUBICSPLINE') };
  close(morphSampler.sampleMorphWeight(cubicMorph, 0.25, false), 0.4375, 1e-5, 'morph CUBIC at 0.25');
  close(morphSampler.sampleMorphWeight(cubicMorph, 0.5, false), 0.75, 1e-5, 'morph CUBIC at 0.5');
  close(morphSampler.sampleMorphWeight(cubicMorph, 0, false), 0, 1e-5, 'morph CUBIC start');
  close(morphSampler.sampleMorphWeight(cubicMorph, 1, false), 1, 1e-5, 'morph CUBIC end');
}

// ---------------------------------------------------------------------------
// 10. 确定性 / 全程有限输出（畸形输入 + 多时间点）
// ---------------------------------------------------------------------------
{
  const clip = {
    name: 'Determinism',
    duration: 1.5,
    keyframes: [],
    boneTracks: [
      {
        boneIndex: 0,
        restTranslation: [NaN, Infinity, 2],
        restRotation: [Infinity, 0, 0, 0],
        restScale: [NaN, 2, -Infinity],
        translation: channel([0, 0.5, 1], [1, 1, 1, NaN, 2, 2, 3, 3, 3], 3, 'LINEAR'),
        rotation: channel([0, 1], [0, 0, 0, 0, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 4, 'CUBICSPLINE'),
        scale: channel([0, 1], [1, 1, 1, Infinity, 1, 1], 3, 'STEP')
      },
      {
        boneIndex: 1,
        restTranslation: [3, 4, 5],
        rotation: channel([0, 1], [0, 0, 0, 1, 0, 0, -Math.SQRT1_2, -Math.SQRT1_2], 4, 'LINEAR')
      }
    ],
    nodeTracks: [{
      nodeIndex: 0,
      restTranslation: [7, 8, 9],
      restRotation: [0, 0, 1, 1],
      restScale: [2, 2, 2],
      translation: channel([0, 1.2], [1, 2, 3, 4, 5, 6], 3, 'CUBICSPLINE')
    }]
  };
  const sampler = new AnimationSampler(clip, 2);
  const times = [-3, -0.5, 0, 0.25, 0.75, 1, 1.499, 1.5, 2.75];
  for (const loop of [true, false]) {
    for (const time of times) {
      const a = sampler.sample(time, loop);
      const b = sampler.sample(time, loop);
      assert.equal(a.size, 2);
      for (const boneIdx of [0, 1]) {
        assertFiniteMatrix(a.get(boneIdx), `determinism bone${boneIdx} t=${time} loop=${loop}`);
        arrayClose(a.get(boneIdx).values, b.get(boneIdx).values, 0, `determinism equal bone${boneIdx} t=${time} loop=${loop}`);
      }
      const na = sampler.sampleNode(0, time, loop);
      const nb = sampler.sampleNode(0, time, loop);
      assertFiniteMatrix(na, `determinism node t=${time} loop=${loop}`);
      arrayClose(na.values, nb.values, 0, `determinism equal node t=${time} loop=${loop}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 11. 性能与分配基准：100 bones × 61 keys × 2000 frames
// ---------------------------------------------------------------------------
{
  const BONES = 100;
  const KEYS = 61;
  const FRAMES = 2000;
  const DURATION = 1;
  const times = new Float32Array(KEYS);
  for (let k = 0; k < KEYS; k++) times[k] = (k / (KEYS - 1)) * DURATION;

  const fill = (values, components, k, comp, value, tangent) => {
    const cubic = values.length === KEYS * 3 * components;
    if (cubic) {
      const base = k * 3 * components;
      values[base + comp] = tangent;
      values[base + components + comp] = value;
      values[base + 2 * components + comp] = tangent;
    } else {
      values[k * components + comp] = value;
    }
  };

  const makeClip = (mode) => {
    const boneTracks = [];
    const cubicFactor = mode === 'CUBICSPLINE' ? 3 : 1;
    for (let b = 0; b < BONES; b++) {
      const tValues = new Float32Array(KEYS * 3 * cubicFactor);
      const rValues = new Float32Array(KEYS * 4 * cubicFactor);
      const sValues = new Float32Array(KEYS * 3 * cubicFactor);
      for (let k = 0; k < KEYS; k++) {
        const a = (k / (KEYS - 1)) * Math.PI * 2 + b * 0.01;
        const half = a * 0.25;
        const q = normalize4([0, Math.sin(half), 0, Math.cos(half)]);
        fill(tValues, 3, k, 0, b * 0.1 + Math.sin(a), 0.1);
        fill(tValues, 3, k, 1, Math.cos(a) * 0.5, -0.1);
        fill(tValues, 3, k, 2, Math.sin(a * 0.5), 0.05);
        for (let c = 0; c < 4; c++) fill(rValues, 4, k, c, q[c], 0.01);
        fill(sValues, 3, k, 0, 1 + 0.1 * Math.sin(a), 0.02);
        fill(sValues, 3, k, 1, 1 + 0.1 * Math.cos(a), -0.02);
        fill(sValues, 3, k, 2, 1, 0);
      }
      boneTracks.push({
        boneIndex: b,
        restTranslation: [b * 0.1, 0, 0],
        restRotation: [0, 0, 0, 1],
        restScale: [1, 1, 1],
        translation: { times, values: tValues, componentCount: 3, interpolation: mode },
        rotation: { times, values: rValues, componentCount: 4, interpolation: mode },
        scale: { times, values: sValues, componentCount: 3, interpolation: mode }
      });
    }
    return { name: `Bench_${mode}`, duration: DURATION, keyframes: [], boneTracks };
  };

  for (const mode of ['LINEAR', 'STEP', 'CUBICSPLINE']) {
    const sampler = new AnimationSampler(makeClip(mode), BONES);
    for (let i = 0; i < 200; i++) sampler.sample((i * 0.017) % 1, true);
    if (global.gc) global.gc();
    const allocBefore = v8.getHeapStatistics().total_allocated_bytes;
    const heapBefore = process.memoryUsage().heapUsed;
    let checksum = 0;
    const start = performance.now();
    for (let i = 0; i < FRAMES; i++) {
      const out = sampler.sample((i * 0.0137) % 1, true);
      assert.equal(out.size, BONES);
      const m = out.get(i % BONES);
      checksum += m.m41 + m.m11 + m.m22 + m.m33;
    }
    const elapsed = performance.now() - start;
    const allocAfter = v8.getHeapStatistics().total_allocated_bytes;
    const heapAfter = process.memoryUsage().heapUsed;
    const usPerFrame = (elapsed * 1000) / FRAMES;
    const allocatedBytesPerFrame = (allocAfter - allocBefore) / FRAMES;
    const heapDeltaMB = (heapAfter - heapBefore) / (1024 * 1024);
    assert.ok(Number.isFinite(checksum), `${mode}: benchmark checksum finite`);
    // 宽松阈值：防止退回逐通道/逐关键帧临时数组 + 多个中间 Matrix 的实现。
    assert.ok(usPerFrame < 5000, `${mode}: ${usPerFrame.toFixed(1)} µs/frame exceeds sanity budget`);
    assert.ok(allocatedBytesPerFrame < 384 * 1024, `${mode}: ${(allocatedBytesPerFrame / 1024).toFixed(1)} KiB/frame exceeds sanity budget`);
    console.log(
      `[animation-benchmark] ${mode}: ${usPerFrame.toFixed(1)} µs/frame, ` +
      `${(allocatedBytesPerFrame / 1024).toFixed(1)} KiB allocated/frame, ` +
      `heapUsed delta ${heapDeltaMB.toFixed(2)} MB over ${FRAMES} frames`
    );
  }
}

console.log('ALL ANIMATION REGRESSION TESTS PASSED');
