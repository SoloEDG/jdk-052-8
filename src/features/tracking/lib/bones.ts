import type { Joint, Vec3 } from '../../../shared/motion';
import { distance } from '../../../shared/vector';
import type { CommitMap, LockMap } from '../model/trackingTypes';
import { lockKey } from '../model/trackingTypes';

export type BoneRange = { lo: number; hi: number; known: boolean };

export function boneRangesFromLocks(
  joints: readonly Joint[],
  obsIndex: ReadonlyArray<ReadonlyMap<string, Vec3>>,
  locks: LockMap,
): Map<string, BoneRange> {
  const ranges = new Map<string, BoneRange>();
  for (const joint of joints) {
    if (!joint.parent) continue;
    const samples: number[] = [];
    obsIndex.forEach((points, frame) => {
      const a = locks.get(lockKey(frame, joint.id));
      const b = locks.get(lockKey(frame, joint.parent!));
      const pa = a ? points.get(a) : undefined;
      const pb = b ? points.get(b) : undefined;
      if (pa && pb) samples.push(distance(pa, pb));
    });
    if (samples.length >= 2) {
      const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
      const spread = Math.max(0.04 * mean, 0.012, ...samples.map(value => Math.abs(value - mean)));
      ranges.set(joint.id, { lo: Math.max(0.001, mean - spread * 1.6), hi: mean + spread * 1.6, known: true });
    } else if (samples.length === 1) {
      const only = samples[0];
      ranges.set(joint.id, { lo: only * 0.9, hi: only * 1.1, known: true });
    } else {
      ranges.set(joint.id, { lo: 0, hi: Number.POSITIVE_INFINITY, known: false });
    }
  }
  return ranges;
}

/** 融合锁点与已提交对应（提交仅采用已确定结果），用于增量求解时的长度学习 */
export function boneRangesFromEvidence(
  joints: readonly Joint[],
  obsIndex: ReadonlyArray<ReadonlyMap<string, Vec3>>,
  locks: LockMap,
  commits: CommitMap,
): Map<string, BoneRange> {
  const pseudoLocks = new Map<string, string>(locks);
  commits.forEach((entry, key) => {
    if (entry.status === 'locked' || entry.status === 'confirmed') {
      if (entry.obsId && !pseudoLocks.has(key)) pseudoLocks.set(key, entry.obsId);
    }
  });
  const learned = boneRangesFromLocks(joints, obsIndex, pseudoLocks);
  // 没有任何已确认证据时，用首帧观测的最近邻几何自举一个宽松范围，
  // 让首帧枚举也能按骨架结构展开，而不是整体留空。
  if ([...learned.values()].some(range => range.known)) return learned;
  return bootstrapRanges(joints, obsIndex[0]);
}

/** 基于单帧无标签观测的点间距离分布与骨架层级，估计每条骨段的长度区间 */
export function bootstrapRanges(
  joints: readonly Joint[],
  points: ReadonlyMap<string, Vec3>,
): Map<string, BoneRange> {
  const coords = [...points.values()];
  const pairDistances: number[] = [];
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = i + 1; j < coords.length; j += 1) {
      pairDistances.push(distance(coords[i], coords[j]));
    }
  }
  pairDistances.sort((a, b) => a - b);
  // 骨段通常是点间距离里偏小的一段；用较低分位作为典型骨段长度
  const typical = pairDistances[Math.floor(pairDistances.length * 0.18)] ?? 0.2;
  const lookup = new Map(joints.map(joint => [joint.id, joint]));
  const depthOf = (id: string): number => {
    let depth = 0;
    let parent = lookup.get(id)?.parent;
    while (parent) {
      depth += 1;
      parent = lookup.get(parent)?.parent;
    }
    return depth;
  };
  const result = new Map<string, BoneRange>();
  for (const joint of joints) {
    if (!joint.parent) continue;
    // 末端骨段（手脚）略长，躯干骨段按典型值；统一给 ±35% 的可学习区间
    const depth = depthOf(joint.id);
    const center = typical * (depth >= 4 ? 1.15 : 1);
    result.set(joint.id, {
      lo: Math.max(0.03, center * 0.55),
      hi: center * 1.5,
      known: true,
    });
  }
  return result;
}

/** 骨段违反代价：父子都有观测时，长度超出范围则重罚 */
export function bonePenalty(
  joints: readonly Joint[],
  assign: Readonly<Record<string, string | null>>,
  points: ReadonlyMap<string, Vec3>,
  ranges: ReadonlyMap<string, BoneRange>,
  weight: number,
): number {
  let penalty = 0;
  for (const joint of joints) {
    if (!joint.parent) continue;
    const childId = assign[joint.id];
    const parentId = assign[joint.parent];
    if (!childId || !parentId) continue;
    const child = points.get(childId);
    const parent = points.get(parentId);
    if (!child || !parent) continue;
    const range = ranges.get(joint.id);
    const length = distance(child, parent);
    if (!range || !range.known) continue;
    if (length < range.lo) penalty += weight * (range.lo - length) ** 2;
    else if (length > range.hi) penalty += weight * (length - range.hi) ** 2;
  }
  return penalty;
}
