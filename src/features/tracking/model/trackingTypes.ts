import type { Joint, Vec3 } from '../../../shared/motion';

/** 一帧中的原始观测（无标签亮点），id 在整个片段内唯一 */
export type Observation = { id: string; frame: number; point: Vec3 };

export type ObservationFrame = { observations: readonly Observation[] };

export type ObservationClip = {
  name: string;
  fps: number;
  joints: readonly Joint[];
  frames: readonly ObservationFrame[];
};

/** 锁点：在 frame 上把 joint 钉到 obsId */
export type Lock = { frame: number; joint: string; obsId: string };

export type LockMap = ReadonlyMap<string, string>;

export const lockKey = (frame: number, joint: string) => frame + ':' + joint;

/** 单帧分配：joint -> 观测 id，null 表示该关节本帧留空（允许短时缺测） */
export type JointAssign = Readonly<Record<string, string | null>>;

export type MissingKind = 'none' | 'true-missing' | 'gap-with-candidate';

export type FrameSolution = {
  frame: number;
  assign: JointAssign;
  /** 本帧未被任何关节占用的观测 id（候选无关点 / 备选观测） */
  unused: readonly string[];
  /** 被判定为与任何关节预测都过远的未占用观测（疑似无关亮点） */
  irrelevant: readonly string[];
  emission: number;
  /** 与次优解释之间的代价差，越小越可疑 */
  margin: number;
  ambiguous: boolean;
  locked: boolean;
  /** 与上一帧相比归属发生变化的关节 */
  changes: readonly string[];
  /** 两条最优解释在本帧分配不同 */
  rivalDiffers: boolean;
  missing: Readonly<Record<string, MissingKind>>;
};

export type SegmentInfo = {
  start: number;
  end: number;
  lockedStart: boolean;
  lockedEnd: boolean;
  cost: number;
  rivalCost: number | null;
};

export type SolveResult = {
  frames: FrameSolution[];
  segments: SegmentInfo[];
  /** 学习到的骨段长度范围（米） */
  boneRanges: ReadonlyMap<string, { lo: number; hi: number; known: boolean }>;
  /** 本次重算实际受影响的区间（补锁点后用于高亮回查） */
  affected: { start: number; end: number } | null;
};

export type CommitStatus = 'locked' | 'confirmed' | 'missing';

export type CommittedEntry = { obsId: string | null; status: CommitStatus };

/** frame:joint -> 已确定对应 */
export type CommitMap = ReadonlyMap<string, CommittedEntry>;

/** 疑难区间（连续歧义帧） */
export type AmbiguityInterval = {
  id: string;
  start: number;
  end: number;
  frames: number[];
  swapped: boolean;
};
