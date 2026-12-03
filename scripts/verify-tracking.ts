/* Node 验证脚本（非应用代码）：esbuild 转译后运行 */
import assert from 'node:assert';
import { createObservationSample } from '../src/features/tracking/lib/sampleObservations';
import { solveTracks, findAmbiguityIntervals, DEFAULT_PARAMS, lockedJointIds } from '../src/features/tracking/lib/solver';
import { decodeObservationClip } from '../src/features/tracking/lib/decodeObservations';
import { buildExport } from '../src/features/tracking/lib/exportTracking';
import { lockKey } from '../src/features/tracking/model/trackingTypes';
import type { LockMap, ObservationClip } from '../src/features/tracking/model/trackingTypes';

let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log('  ✓', name);
};

const { clip, locks: seedLocks } = createObservationSample();
const seedLockMap: LockMap = new Map(seedLocks.map(lock => [lockKey(lock.frame, lock.joint), lock.obsId]));

// 1. 无锁求解：互斥（同一观测不会分给两个关节）
const free = solveTracks(clip, new Map(), new Map());
check('每帧观测互斥：同一观测最多属于一个关节', () => {
  for (const frame of free.frames) {
    const used = Object.values(frame.assign).filter((id): id is string => id !== null);
    assert.equal(new Set(used).size, used.length, 'F' + frame.frame + ' 存在观测重复分配');
  }
});

check('所有观测要么被占用，要么进入 unused', () => {
  for (const frame of free.frames) {
    const used = new Set(Object.values(frame.assign).filter((id): id is string => id !== null));
    const all = clip.frames[frame.frame].observations.map(obs => obs.id);
    for (const id of all) assert.ok(used.has(id) || frame.unused.includes(id));
    assert.equal(used.size + frame.unused.length, all.length);
  }
});

// 2. 真正缺测：F38–F44 wrist_l 无观测 → 锚点约束下留空且标记 true-missing
check('遮挡区间 wrist_l 留空并标记为真正缺测', () => {
  const locked = solveTracks(clip, seedLockMap, new Map());
  for (let f = 38; f <= 44; f += 1) {
    const frame = locked.frames[f];
    assert.equal(frame.assign.wrist_l, null);
    assert.equal(frame.missing.wrist_l, 'true-missing');
  }
});

// 3. 无关亮点被识别（锚点约束下预测可靠）
check('无关亮点被标记（clutter 点进入 irrelevant）', () => {
  const locked = solveTracks(clip, seedLockMap, new Map());
  const flagged = locked.frames.filter(f => f.irrelevant.length > 0).map(f => f.frame);
  for (const f of [30, 31, 32, 33, 34, 63, 64, 65, 66]) assert.ok(flagged.includes(f), 'F' + f + ' 应检出无关点');
  for (const f of flagged) {
    for (const id of locked.frames[f].irrelevant) assert.ok(id.startsWith('clutter-'));
  }
});

// 4. 锁点严格生效
check('锁点帧的关节必须取锁点观测', () => {
  const locked = solveTracks(clip, seedLockMap, new Map());
  seedLockMap.forEach((obsId, key) => {
    const [frameText, joint] = key.split(':');
    assert.equal(locked.frames[Number(frameText)].assign[joint], obsId);
  });
});

// 5. 交叉区间：早晚锁点决定身份延续
const crossing = solveTracks(clip, seedLockMap, new Map());
check('双腕交叉区间（F55–F68）两条腕轨迹各自延续、不互换', () => {
  // 用轨迹连续性判断：每帧 wrist_l 与上一帧 wrist_l 的距离应小于“换成另一条轨迹”的距离
  const point = (frame: number, obsId: string | null) =>
    obsId ? clip.frames[frame].observations.find(o => o.id === obsId)!.point : null;
  let swaps = 0;
  for (let f = 56; f <= 68; f += 1) {
    const cur = point(f, crossing.frames[f].assign.wrist_l);
    const prev = point(f - 1, crossing.frames[f - 1].assign.wrist_l);
    const other = point(f, crossing.frames[f].assign.wrist_r);
    if (!cur || !prev || !other) continue;
    const d = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    if (d(cur, prev) > d(cur, other) * 1.05) swaps += 1;
  }
  assert.ok(swaps <= 1, '交叉区间出现身份互换，swaps=' + swaps);
});

check('无锁时交叉区间至少出现一个歧义帧（两条解释竞争）', () => {
  const ambiguous = free.frames.filter(f => f.ambiguous).map(f => f.frame);
  assert.ok(ambiguous.some(f => f >= 50 && f <= 72), '交叉区间未报告歧义，实际=' + ambiguous.join(','));
});

check('补锁点后受影响区间被重新求解并报告 affected', () => {
  const before = solveTracks(clip, new Map(), new Map());
  const partial: LockMap = new Map([
    [lockKey(2, 'wrist_l'), seedLockMap.get(lockKey(2, 'wrist_l'))!],
    [lockKey(2, 'wrist_r'), seedLockMap.get(lockKey(2, 'wrist_r'))!],
  ]);
  const after = solveTracks(clip, partial, new Map(), before);
  assert.ok(after.affected !== null);
  assert.ok(after.affected.start <= 2 && after.affected.end >= 2);
});

// 6. 歧义区间检测
check('findAmbiguityIntervals 返回连续（含单点）区间', () => {
  const intervals = findAmbiguityIntervals(free);
  for (const interval of intervals) {
    assert.ok(interval.frames.length >= 1);
    for (let i = 1; i < interval.frames.length; i += 1) {
      assert.equal(interval.frames[i], interval.frames[i - 1] + 1);
    }
  }
});

check('带完整锚点时关联准确率达到 100%（含交叉不互换）', () => {
  const locked = solveTracks(clip, seedLockMap, new Map());
  const hidden = (frame: number, joint: string) =>
    (joint === 'wrist_l' && frame >= 38 && frame <= 44) ||
    (joint === 'elbow_r' && frame >= 80 && frame <= 83);
  let correct = 0;
  let total = 0;
  clip.frames.forEach((_, frame) => {
    let serial = 0;
    for (const joint of clip.joints) {
      if (hidden(frame, joint.id)) continue;
      const truthId = 'f' + frame + '-' + serial;
      serial += 1;
      total += 1;
      if (locked.frames[frame].assign[joint.id] === truthId) correct += 1;
    }
  });
  assert.equal(correct, total);
});

check('交叉核心帧被标记为歧义（低 margin 或竞争解释）', () => {
  const locked = solveTracks(clip, seedLockMap, new Map());
  const core = locked.frames.filter(f => f.frame >= 56 && f.frame <= 66);
  assert.ok(core.some(f => f.ambiguous), '交叉区间应至少有一个歧义帧');
  const tightest = core.reduce((a, b) => (a.margin < b.margin ? a : b));
  assert.ok(tightest.margin < DEFAULT_PARAMS.ambiguityMargin);
});

// 7. 导出：只含确定对应、保留缺测、带来源
check('导出保留 null 缺测且每条对应可回查原观测组', () => {
  const commits = new Map();
  crossing.frames.forEach((frame, f) => {
    for (const joint of clip.joints) {
      const obsId = frame.assign[joint.id];
      if (obsId !== null && !frame.ambiguous) {
        commits.set(lockKey(f, joint.id), { obsId, status: f === 2 || f === 92 ? 'locked' : 'confirmed' });
      }
    }
  });
  const { motion, provenance } = buildExport(clip, commits, crossing);
  assert.equal(motion.frames.length, clip.frames.length);
  // 遮挡帧保留 null
  for (let f = 38; f <= 44; f += 1) assert.equal(motion.frames[f - 0].wrist_l, null);
  assert.ok(provenance.length > 0);
  for (const item of provenance) {
    assert.ok(item.obsId.length > 0);
    assert.equal(item.observationGroup, 'frame-' + item.frame + '/observations');
    const source = clip.frames[item.frame].observations.find(o => o.id === item.obsId);
    assert.ok(source);
    assert.deepEqual(item.point, [...source!.point]);
  }
});

// 8. 导入解码：空帧（全缺测）与带锁文件
check('解码器接受空观测帧与锁点，拒绝非法锁点', () => {
  const payload = {
    format: 'motion-desk/observations-1',
    name: '单元测试', fps: 30,
    joints: clip.joints,
    frames: clip.frames.map((frame, index) =>
      index === 5 ? { observations: [] } : { observations: frame.observations }),
    locks: seedLocks,
  };
  const decoded = decodeObservationClip(JSON.stringify(payload));
  assert.equal(decoded.clip.frames[5].observations.length, 0);
  assert.equal(decoded.locks.length, seedLocks.length);
  const bad = { ...payload, locks: [{ frame: 5, joint: 'wrist_l', obsId: 'does-not-exist' }] };
  assert.throws(() => decodeObservationClip(JSON.stringify(bad)));
});

// 9. 骨段长度学习：交叉解的肘-腕长度稳定在合理范围
check('学习到的骨段长度范围有限且为正', () => {
  const range = crossing.boneRanges.get('wrist_l');
  assert.ok(range && range.known && range.lo > 0 && isFinite(range.hi) && range.hi > range.lo);
});

// 10. 留空允许短时缺测但不长期滥用：整段 wrist_l 缺测帧数等于真实遮挡数
check('wrist_l 留空帧数与真实遮挡一致（不无端留空）', () => {
  const gaps = crossing.frames.filter(f => f.assign.wrist_l === null).map(f => f.frame);
  const expected = Array.from({ length: 7 }, (_, i) => i + 38);
  assert.deepEqual(gaps, expected);
});

console.log('\n全部 ' + passed + ' 项验证通过');
