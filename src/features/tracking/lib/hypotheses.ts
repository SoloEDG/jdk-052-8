import type { Joint, Vec3 } from '../../../shared/motion';
import { distance } from '../../../shared/vector';
import type { BoneRange } from './bones';
import type { JointAssign, Observation } from '../model/trackingTypes';

export type Hypothesis = {
  assign: JointAssign;
  unused: readonly string[];
  emission: number;
  used: ReadonlySet<string>;
  /** 显式构造的同级关节交换解释，需在 beam 截断中保留 */
  swap?: boolean;
};

export type CandidateOption = { obsId: string | null; d: number };

/** 每个关节的候选（含留空），按到预测点的距离排序 */
export function jointOptions(
  observations: readonly Observation[],
  target: Vec3 | null,
  locked: string | null,
  gate: number,
  gapPenalty: number,
): CandidateOption[] {
  if (locked) return [{ obsId: locked, d: 0 }];
  // 无预测时给所有观测一个很小的中性代价，让分配主要由骨段长度与后续转移决定
  const neutral = target ? 0 : 0.02;
  const options: CandidateOption[] = observations
    .map(obs => ({ obsId: obs.id, d: target ? distance(obs.point, target) : neutral }))
    .filter(option => option.d <= gate)
    .sort((a, b) => a.d - b.d)
    .slice(0, 6);
  options.push({ obsId: null, d: Math.sqrt(gapPenalty) });
  return options;
}

type Partial = {
  assign: Map<string, string | null>;
  taken: Set<string>;
  emission: number;
  bone: number;
};

function incrementalBone(
  joint: Joint,
  obsId: string | null,
  assign: ReadonlyMap<string, string | null>,
  points: ReadonlyMap<string, Vec3>,
  ranges: ReadonlyMap<string, BoneRange>,
): number {
  if (!joint.parent || !obsId) return 0;
  const parentObs = assign.get(joint.parent);
  if (!parentObs) return 0;
  const child = points.get(obsId);
  const parent = points.get(parentObs);
  if (!child || !parent) return 0;
  const range = ranges.get(joint.id);
  if (!range || !range.known) return 0;
  const length = distance(child, parent);
  if (length < range.lo) return (range.lo - length) ** 2;
  if (length > range.hi) return (length - range.hi) ** 2;
  return 0;
}

/**
 * 贪心串行匹配：每一步在所有未处理关节 × 可用观测中选取代价最小的一对，
 * 天然满足互斥；通过不同平局打破种子生成多条多样化完整分配。
 * 候选列表与关节查找只计算一次，骨段代价增量计算，避免热路径上的 Map 拷贝。
 */
function greedyMatch(
  joints: readonly Joint[],
  observations: readonly Observation[],
  predict: ReadonlyMap<string, Vec3 | null>,
  lock: ReadonlyMap<string, string>,
  gate: number,
  gapPenalty: number,
  ranges: ReadonlyMap<string, BoneRange>,
  boneWeight: number,
  tieSeed: number,
): Hypothesis {
  const pointById = new Map(observations.map(obs => [obs.id, obs.point]));
  const jointById = new Map(joints.map(joint => [joint.id, joint]));
  const assign = new Map<string, string | null>();
  const taken = new Set<string>();
  let emission = 0;

  // 预计算每个关节的候选（观测 id + 距离平方），含留空；只算一次
  const candidatesById = new Map<string, Array<{ obsId: string | null; cost: number }>>();
  for (const joint of joints) {
    const locked = lock.get(joint.id);
    if (locked && pointById.has(locked)) {
      candidatesById.set(joint.id, [{ obsId: locked, cost: 0 }]);
      continue;
    }
    const target = predict.get(joint.id) ?? null;
    const neutral = target ? 0 : 0.02;
    const list: Array<{ obsId: string | null; cost: number }> = [];
    for (const obs of observations) {
      const d = target ? distance(obs.point, target) : neutral;
      if (d <= gate) list.push({ obsId: obs.id, cost: d * d });
    }
    list.sort((a, b) => a.cost - b.cost);
    list.push({ obsId: null, cost: gapPenalty }); // 留空
    candidatesById.set(joint.id, list);
  }

  // 锁点先放
  const pending = new Set<string>();
  for (const joint of joints) {
    const locked = lock.get(joint.id);
    if (locked && pointById.has(locked)) {
      assign.set(joint.id, locked);
      taken.add(locked);
    } else {
      pending.add(joint.id);
    }
  }

  const boneDelta = (joint: Joint, obsId: string | null): number => {
    if (!joint.parent || !obsId) return 0;
    const parentObs = assign.get(joint.parent);
    if (!parentObs) return 0;
    const child = pointById.get(obsId)!;
    const parent = pointById.get(parentObs)!;
    const range = ranges.get(joint.id);
    if (!range || !range.known) return 0;
    const length = distance(child, parent);
    if (length < range.lo) return boneWeight * (range.lo - length) ** 2;
    if (length > range.hi) return boneWeight * (length - range.hi) ** 2;
    return 0;
  };

  let seed = tieSeed;
  while (pending.size) {
    let best: { joint: string; obsId: string | null; score: number } | null = null;
    for (const jointId of pending) {
      const joint = jointById.get(jointId)!;
      for (const option of candidatesById.get(jointId)!) {
        if (option.obsId !== null && taken.has(option.obsId)) continue;
        const score = option.cost + boneDelta(joint, option.obsId);
        if (!best || score < best.score - 1e-12 ||
          (Math.abs(score - best.score) < 1e-12 && seed % 2 === 0)) {
          best = { joint: jointId, obsId: option.obsId, score };
        }
      }
    }
    if (!best) break;
    assign.set(best.joint, best.obsId);
    if (best.obsId) taken.add(best.obsId);
    emission += best.score;
    pending.delete(best.joint);
    seed += 1;
  }

  const record: Record<string, string | null> = {};
  for (const joint of joints) record[joint.id] = assign.get(joint.id) ?? null;
  const unused = observations.map(obs => obs.id).filter(id => !taken.has(id));
  return { assign: record, unused, emission, used: new Set(taken) };
}

/**
 * 针对交叉的同级关节（如双腕、双肩）：基于帧内候选直接构造“交换身份”解释。
 * 不依赖基础解是否已选错——只要两个关节的门限内有共同候选，就把对方的
 * 首选观测互换，保证两种等距解释都进入候选集，交给帧间锁点与轨迹连续性裁决。
 */
function swapVariants(
  base: Hypothesis,
  joints: readonly Joint[],
  observations: readonly Observation[],
  predict: ReadonlyMap<string, Vec3 | null>,
  gate: number,
  lock: ReadonlyMap<string, string>,
): Hypothesis[] {
  const variants: Hypothesis[] = [];
  const pointById = new Map(observations.map(obs => [obs.id, obs.point]));
  const sameParent = new Map<string, string[]>();
  for (const joint of joints) {
    if (!joint.parent) continue;
    const list = sameParent.get(joint.parent) ?? [];
    list.push(joint.id);
    sameParent.set(joint.parent, list);
  }

  for (const siblings of sameParent.values()) {
    for (let i = 0; i < siblings.length; i += 1) {
      for (let j = i + 1; j < siblings.length; j += 1) {
        const a = siblings[i];
        const b = siblings[j];
        if (lock.has(a) || lock.has(b)) continue;
        // 独立取每个关节门限内的最近候选，避免基础解已选错时交换也跟着错
        const nearest = (jointId: string) => {
          const target = predict.get(jointId);
          let best: { obsId: string; d: number } | null = null;
          for (const obs of observations) {
            const d = target ? distance(obs.point, target) : 0.02;
            if (d > gate) continue;
            if (!best || d < best.d) best = { obsId: obs.id, d };
          }
          return best;
        };
        const choiceA = nearest(a);
        const choiceB = nearest(b);
        if (!choiceA || !choiceB || choiceA.obsId === choiceB.obsId) continue;
        const targetA = predict.get(a) ?? null;
        const targetB = predict.get(b) ?? null;
        const pointA = pointById.get(choiceA.obsId)!;
        const pointB = pointById.get(choiceB.obsId)!;
        const reachable = (target: Vec3 | null, point: Vec3) =>
          !target || distance(target, point) <= gate;
        // 互换后两个观测仍要分别落在对方关节的门限内（真等距才可互换）
        if (!reachable(targetA, pointB) || !reachable(targetB, pointA)) continue;
        // 互斥：交换进来的观测不能已被 a/b 之外的关节占用
        const occupiedByOthers = new Set(
          Object.entries(base.assign)
            .filter(([jointId]) => jointId !== a && jointId !== b)
            .map(([, obsId]) => obsId)
            .filter((obsId): obsId is string => obsId !== null),
        );
        if (occupiedByOthers.has(choiceA.obsId) || occupiedByOthers.has(choiceB.obsId)) continue;
        const assign = { ...base.assign, [a]: choiceB.obsId, [b]: choiceA.obsId };
        const used = new Set(Object.values(assign).filter((v): v is string => v !== null));
        const unused = observations.map(obs => obs.id).filter(id => !used.has(id));
        let emission = 0;
        for (const joint of joints) {
          const obsId = assign[joint.id];
          if (obsId === null) continue;
          const target = predict.get(joint.id);
          if (target) emission += distance(pointById.get(obsId)!, target) ** 2;
        }
        variants.push({ assign, unused, emission, used, swap: true });
      }
    }
  }
  return variants;
}

/**
 * 帧假设枚举：
 * 1) 多起点贪心串行匹配生成多条高质量、满足互斥的完整分配；
 * 2) 束搜索补充局部多样化假设（含留空分支）；
 * 3) 对可互换的同级关节显式补充交换解释，避免交叉帧剪枝丢解；
 * 供 Viterbi 在帧间结合锁点与轨迹连续性做全局选择。
 */
export function enumerateHypotheses(
  frame: number,
  joints: readonly Joint[],
  observations: readonly Observation[],
  predict: ReadonlyMap<string, Vec3 | null>,
  lock: ReadonlyMap<string, string>,
  gate: number,
  gapPenalty: number,
  ranges: ReadonlyMap<string, BoneRange> = new Map(),
  boneWeight = 9,
  beam = 160,
): Hypothesis[] {
  const obsById = new Map(observations.map(item => [item.id, item]));
  for (const obsId of lock.values()) {
    if (!obsById.has(obsId)) throw new Error('F' + frame + ' 锁点指向的观测不在该帧');
  }

  const greedySeeds = [0, 1, 2, 3];
  const greedy = greedySeeds.map(seed =>
    greedyMatch(joints, observations, predict, lock, gate, gapPenalty, ranges, boneWeight, seed));

  const optionsByJoint = joints.map(joint => ({
    joint,
    options: jointOptions(observations, predict.get(joint.id) ?? null,
      lock.get(joint.id) ?? null, gate, gapPenalty),
  }));
  const pointMap = new Map(observations.map(obs => [obs.id, obs.point]));
  const beamLimit = Math.floor(beam * 0.5);

  let beamPartials: Partial[] = [{ assign: new Map(), taken: new Set(), emission: 0, bone: 0 }];
  for (const { joint, options } of optionsByJoint) {
    const next: Partial[] = [];
    for (const partial of beamPartials) {
      for (const option of options) {
        if (option.obsId !== null && partial.taken.has(option.obsId)) continue;
        const assign = new Map(partial.assign);
        const taken = new Set(partial.taken);
        assign.set(joint.id, option.obsId);
        if (option.obsId) taken.add(option.obsId);
        const emission = partial.emission +
          (option.obsId === null ? gapPenalty : option.d * option.d);
        const bone = partial.bone +
          boneWeight * incrementalBone(joint, option.obsId, assign, pointMap, ranges);
        next.push({ assign, taken, emission, bone });
      }
    }
    next.sort((a, b) => (a.emission + a.bone) - (b.emission + b.bone));
    const seen = new Set<string>();
    beamPartials = [];
    for (const partial of next) {
      const signature = [...partial.assign.values()].map(v => v ?? '∅').join('|');
      if (seen.has(signature)) continue;
      seen.add(signature);
      beamPartials.push(partial);
      if (beamPartials.length >= beamLimit) break;
    }
  }

  const beamHypotheses: Hypothesis[] = beamPartials.map(partial => {
    const assign: Record<string, string | null> = {};
    for (const joint of joints) assign[joint.id] = partial.assign.get(joint.id) ?? null;
    const unused = observations.map(obs => obs.id).filter(id => !partial.taken.has(id));
    return { assign, unused, emission: partial.emission, used: new Set(partial.taken) };
  });

  // 在最优贪心解上生成同级关节交换解释，并保证它们不被后面的 beam 截断
  const swaps = greedy
    .slice(0, 3)
    .flatMap(base => swapVariants(base, joints, observations, predict, gate, lock));

  const all = [...greedy, ...beamHypotheses];
  const dedup = new Map<string, Hypothesis>();
  for (const hypothesis of all) {
    const signature = JSON.stringify(hypothesis.assign);
    if (!dedup.has(signature)) dedup.set(signature, hypothesis);
  }
  const protectedSwaps: Hypothesis[] = [];
  for (const variant of swaps) {
    const signature = JSON.stringify(variant.assign);
    if (!dedup.has(signature)) {
      dedup.set(signature, variant);
      protectedSwaps.push(variant);
    }
  }
  const regular = [...dedup.values()]
    .filter(hypothesis => !protectedSwaps.includes(hypothesis))
    .sort((a, b) => a.emission - b.emission)
    .slice(0, beam - protectedSwaps.length);
  return [...regular, ...protectedSwaps].sort((a, b) => a.emission - b.emission);
}
