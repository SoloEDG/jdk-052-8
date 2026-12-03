import type { Vec3 } from '../../../shared/motion';
import { distance } from '../../../shared/vector';
import { bonePenalty, boneRangesFromEvidence, type BoneRange } from './bones';
import { enumerateHypotheses, type Hypothesis } from './hypotheses';
import { predictFrame, type PredictionContext } from './predictor';
import type {
  AmbiguityInterval, CommitMap, FrameSolution, JointAssign, LockMap,
  MissingKind, ObservationClip, SegmentInfo, SolveResult,
} from '../model/trackingTypes';
import { lockKey } from '../model/trackingTypes';

export type SolverParams = {
  /** 观测与预测的关联门限（米） */
  gate: number;
  /** 单关节留空一帧的代价 */
  gapPenalty: number;
  /** 骨段长度违反的权重 */
  boneWeight: number;
  /** 判定无关亮点的距离门限（米） */
  irrelevantGate: number;
  /** 每帧保留的最大假设数 */
  beamWidth: number;
  /** 两条解释代价差小于该值视为歧义 */
  ambiguityMargin: number;
};

export const DEFAULT_PARAMS: SolverParams = {
  gate: 0.42,
  gapPenalty: 0.075,
  boneWeight: 9,
  irrelevantGate: 0.55,
  beamWidth: 40,
  ambiguityMargin: 0.012,
};

type Entry = { cost: number; bp: number; prevRank: number };
type FrameTable = {
  hypotheses: Array<Hypothesis & { nodeCost: number }>;
  paths: Entry[][]; // paths[state][rank]
};

type Ending = { state: number; rank: number; cost: number };

export function buildObsIndex(clip: ObservationClip): Map<string, Vec3>[] {
  return clip.frames.map(frame => new Map(frame.observations.map(obs => [obs.id, obs.point])));
}

export function locksByFrame(locks: LockMap): Map<number, Map<string, string>> {
  const result = new Map<number, Map<string, string>>();
  locks.forEach((obsId, key) => {
    const [frameText, joint] = key.split(':');
    const frame = Number(frameText);
    if (!result.has(frame)) result.set(frame, new Map());
    result.get(frame)!.set(joint, obsId);
  });
  return result;
}

/** 以锁点帧为锚切段，相邻段在锚帧重叠，保证每条路径都被两端或一端锁点约束 */
function splitSegments(frameCount: number, lockedFrames: ReadonlySet<number>) {
  const anchors = [...lockedFrames].sort((a, b) => a - b);
  if (!anchors.length) return [{ start: 0, end: frameCount - 1 }];
  const spans: Array<{ start: number; end: number }> = [{ start: 0, end: anchors[0] }];
  for (let i = 0; i < anchors.length - 1; i += 1) spans.push({ start: anchors[i], end: anchors[i + 1] });
  spans.push({ start: anchors[anchors.length - 1], end: frameCount - 1 });
  return spans.filter((span, index, all) =>
    span.end >= span.start && (index === 0 || span.end > all[index - 1].end));
}

function sameAssign(a: JointAssign, b: JointAssign) {
  for (const key of Object.keys(a)) if (a[key] !== b[key]) return false;
  return true;
}

function runSegment(
  ctx: PredictionContext,
  clip: ObservationClip,
  obsIndex: ReadonlyArray<ReadonlyMap<string, Vec3>>,
  frameLocks: ReadonlyMap<number, Map<string, string>>,
  ranges: ReadonlyMap<string, BoneRange>,
  params: SolverParams,
  span: { start: number; end: number },
) {
  const tables: FrameTable[] = [];
  let greedyPrev: JointAssign | null = null;
  let greedyBefore: JointAssign | null = null;

  for (let frame = span.start; frame <= span.end; frame += 1) {
    const tableIndex = frame - span.start;
    const prediction = predictFrame(ctx, frame, greedyPrev, greedyBefore);
    const lock = frameLocks.get(frame) ?? new Map<string, string>();
    const scored = enumerateHypotheses(
      frame, ctx.joints, clip.frames[frame].observations, prediction, lock,
      params.gate, params.gapPenalty, ranges, params.boneWeight,
    ).map(hypothesis => ({
      ...hypothesis,
      nodeCost: hypothesis.emission +
        bonePenalty(ctx.joints, hypothesis.assign, obsIndex[frame], ranges, params.boneWeight),
    }));
    // 交换解释即使发射代价略高也强制保留，交由帧间锁点与轨迹连续性裁决
    const protectedSwaps = scored.filter(hypothesis => hypothesis.swap);
    const regular = scored
      .filter(hypothesis => !hypothesis.swap)
      .sort((a, b) => a.nodeCost - b.nodeCost)
      .slice(0, Math.max(8, params.beamWidth - protectedSwaps.length));
    const hypotheses = [...regular, ...protectedSwaps]
      .sort((a, b) => a.nodeCost - b.nodeCost)
      .slice(0, params.beamWidth + protectedSwaps.length);

    const paths: Entry[][] = hypotheses.map(() => []);
    if (tableIndex === 0) {
      hypotheses.forEach((_, index) => {
        paths[index] = [{ cost: hypotheses[index].nodeCost, bp: -1, prevRank: -1 }];
      });
    } else {
      const previous = tables[tableIndex - 1];
      const beforeTable = tableIndex >= 2 ? tables[tableIndex - 2] : null;
      // 预测点依赖 (t-1, t-2) 的具体路径；按“前驱状态 × 前驱回溯秩”缓存，仅算一次
      const predictionCache = new Map<string, Map<string, Vec3 | null>>();
      const predictionsFor = (prevState: number, prevRank: number) => {
        const key = prevState + ':' + prevRank;
        const cached = predictionCache.get(key);
        if (cached) return cached;
        const prevAssign = previous.hypotheses[prevState].assign;
        const beforeEntry = beforeTable ? previous.paths[prevState][prevRank] : null;
        const beforeAssign = beforeEntry && beforeTable
          ? beforeTable.hypotheses[beforeEntry.bp]?.assign ?? null
          : null;
        const predictions = predictFrame(ctx, frame, prevAssign, beforeAssign);
        predictionCache.set(key, predictions);
        return predictions;
      };
      const edgeOf = (assign: JointAssign, prevState: number, prevRank: number): number => {
        const predictions = predictionsFor(prevState, prevRank);
        let cost = 0;
        for (const joint of ctx.joints) {
          const obsId = assign[joint.id];
          if (obsId === null) continue;
          const point = obsIndex[frame].get(obsId);
          const predicted = predictions.get(joint.id);
          if (!point || !predicted) continue;
          const dx = point[0] - predicted[0];
          const dy = point[1] - predicted[1];
          const dz = point[2] - predicted[2];
          cost += dx * dx + dy * dy + dz * dz;
        }
        return cost;
      };
      hypotheses.forEach((hypothesis, index) => {
        const candidates: Entry[] = [];
        previous.hypotheses.forEach((_, prevState) => {
          previous.paths[prevState].forEach((path, prevRank) => {
            const edge = edgeOf(hypothesis.assign, prevState, prevRank);
            candidates.push({ cost: path.cost + edge + hypothesis.nodeCost, bp: prevState, prevRank });
          });
        });
        candidates.sort((a, b) => a.cost - b.cost);
        const kept: Entry[] = [];
        const seen = new Set<string>();
        for (const candidate of candidates) {
          const signature = candidate.bp + ':' + candidate.prevRank;
          if (seen.has(signature)) continue;
          seen.add(signature);
          kept.push(candidate);
          if (kept.length === 2) break; // 保留最优、次优两条解释
        }
        paths[index] = kept;
      });
    }

    tables.push({ hypotheses, paths });
    const bestState = paths
      .map((ranks, index) => ({ cost: ranks[0]?.cost ?? Number.POSITIVE_INFINITY, index }))
      .sort((a, b) => a.cost - b.cost)[0];
    greedyBefore = greedyPrev;
    greedyPrev = bestState ? hypotheses[bestState.index].assign : null;
  }

  const endings: Ending[] = [];
  const lastTable = tables[tables.length - 1];
  lastTable.paths.forEach((ranks, state) => {
    ranks.forEach((entry, rank) => endings.push({ state, rank, cost: entry.cost }));
  });
  endings.sort((a, b) => a.cost - b.cost);
  const bestEnding = endings[0];
  const rivalEnding = endings.find(item =>
    item.state !== bestEnding.state || item.rank !== bestEnding.rank) ?? null;

  function reconstruct(ending: Ending) {
    const chain: Array<{ frame: number; state: number; rank: number }> = [];
    let state = ending.state;
    let rank = ending.rank;
    for (let t = tables.length - 1; t >= 0; t -= 1) {
      chain.unshift({ frame: span.start + t, state, rank });
      if (t === 0) break;
      const entry = tables[t].paths[state][rank] ?? tables[t].paths[state][0];
      state = entry.bp;
      rank = entry.prevRank;
    }
    return chain;
  }

  return {
    tables,
    best: reconstruct(bestEnding),
    rival: rivalEnding ? reconstruct(rivalEnding) : null,
    bestCost: bestEnding.cost,
    rivalCost: rivalEnding?.cost ?? null,
  };
}

export function solveTracks(
  clip: ObservationClip,
  locks: LockMap,
  commits: CommitMap,
  previous: SolveResult | null = null,
  params: SolverParams = DEFAULT_PARAMS,
): SolveResult {
  const obsIndex = buildObsIndex(clip);
  const ctx: PredictionContext = { joints: clip.joints, obsIndex };
  const frameLocks = locksByFrame(locks);
  const ranges = boneRangesFromEvidence(clip.joints, obsIndex, locks, commits);
  const segments = splitSegments(clip.frames.length, new Set(frameLocks.keys()));

  const solutions: FrameSolution[] = [];
  const segmentInfos: SegmentInfo[] = [];
  const previousAssign = new Map<number, JointAssign>();
  previous?.frames.forEach(item => previousAssign.set(item.frame, item.assign));
  const solvedFrames = new Set<number>();

  for (const span of segments) {
    const outcome = runSegment(ctx, clip, obsIndex, frameLocks, ranges, params, span);
    const rivalByFrame = new Map((outcome.rival ?? []).map(item => [item.frame, item]));
    const tableByFrame = new Map(outcome.tables.map((table, offset) => [span.start + offset, table]));

    for (const node of outcome.best) {
      // 锚帧已由前一段（锁点约束下）求解，后续重叠段不再覆盖
      if (solvedFrames.has(node.frame)) continue;
      solvedFrames.add(node.frame);
      const table = tableByFrame.get(node.frame)!;
      const hypothesis = table.hypotheses[node.state];
      const rivalNode = rivalByFrame.get(node.frame);
      const rivalHyp = rivalNode ? table.hypotheses[rivalNode.state] : null;
      const rivalDiffers = rivalHyp ? !sameAssign(hypothesis.assign, rivalHyp.assign) : false;

      const localCosts = table.hypotheses.map(item => item.nodeCost).sort((a, b) => a - b);
      const margin = localCosts.length > 1 ? localCosts[1] - localCosts[0] : Number.POSITIVE_INFINITY;

      const prior = solutions.at(-1)?.assign ?? null;
      const changes = prior
        ? clip.joints.map(joint => joint.id).filter(id => prior[id] !== hypothesis.assign[id])
        : [];

      const prediction = predictFrame(
        ctx, node.frame, solutions.at(-1)?.assign ?? null, solutions.at(-2)?.assign ?? null,
      );
      const irrelevant: string[] = [];
      const hasAnyPrediction = [...prediction.values()].some(target => target !== null);
      if (hasAnyPrediction) {
        for (const obsId of hypothesis.unused) {
          const point = obsIndex[node.frame].get(obsId)!;
          let nearest = Number.POSITIVE_INFINITY;
          prediction.forEach(target => {
            if (target) nearest = Math.min(nearest, distance(point, target));
          });
          if (nearest > params.irrelevantGate) irrelevant.push(obsId);
        }
      }

      const missing: Record<string, MissingKind> = {};
      for (const joint of clip.joints) {
        if (hypothesis.assign[joint.id] !== null) {
          missing[joint.id] = 'none';
          continue;
        }
        const target = prediction.get(joint.id);
        // 只有门限内、且当前未被其他关节占用的观测才算“可用候选”
        const openCandidate = target
          ? clip.frames[node.frame].observations.some(obs =>
              hypothesis.unused.includes(obs.id) && distance(obs.point, target) <= params.gate)
          : false;
        missing[joint.id] = openCandidate ? 'gap-with-candidate' : 'true-missing';
      }

      solutions.push({
        frame: node.frame,
        assign: hypothesis.assign,
        unused: hypothesis.unused,
        irrelevant,
        emission: hypothesis.emission,
        margin,
        ambiguous: rivalDiffers || margin < params.ambiguityMargin,
        locked: frameLocks.has(node.frame),
        changes,
        rivalDiffers,
        missing,
      });
    }

    segmentInfos.push({
      start: span.start,
      end: span.end,
      lockedStart: frameLocks.has(span.start),
      lockedEnd: frameLocks.has(span.end),
      cost: outcome.bestCost,
      rivalCost: outcome.rivalCost,
    });
  }

  let affected: { start: number; end: number } | null = null;
  if (previous) {
    const changed = solutions
      .filter(item => {
        const old = previousAssign.get(item.frame);
        return !old || !sameAssign(old, item.assign);
      })
      .map(item => item.frame);
    if (changed.length) {
      const first = changed[0];
      const lastFrame = changed[changed.length - 1];
      const containing = segmentInfos.filter(seg => seg.start <= lastFrame && seg.end >= first);
      affected = {
        start: Math.min(first, ...containing.map(seg => seg.start)),
        end: Math.max(lastFrame, ...containing.map(seg => seg.end)),
      };
    }
  }

  return { frames: solutions, segments: segmentInfos, boneRanges: ranges, affected };
}

export function findAmbiguityIntervals(
  result: SolveResult,
  params: SolverParams = DEFAULT_PARAMS,
): AmbiguityInterval[] {
  const intervals: AmbiguityInterval[] = [];
  let run: number[] = [];
  const flush = () => {
    if (!run.length) return;
    const start = run[0];
    const end = run[run.length - 1];
    const swapped = result.frames.slice(start, end + 1).some(frame => frame.rivalDiffers);
    intervals.push({ id: 'amb:' + start + '-' + end, start, end, frames: [...run], swapped });
    run = [];
  };  result.frames.forEach(frame => {
    // 竞争解释不同，或帧内代价裕度低于阈值（含交叉核心的低 margin 帧）
    if (frame.ambiguous && (frame.rivalDiffers || frame.margin < params.ambiguityMargin * 6)) {
      run.push(frame.frame);
    } else {
      flush();
    }
  });
  flush();
  return intervals;
}

export function lockedJointIds(locks: LockMap, frame: number): string[] {
  const ids: string[] = [];
  locks.forEach((_, key) => {
    const [text, joint] = key.split(':');
    if (Number(text) === frame) ids.push(joint);
  });
  return ids;
}

export function isLockedAt(locks: LockMap, frame: number, joint: string) {
  return locks.has(lockKey(frame, joint));
}
