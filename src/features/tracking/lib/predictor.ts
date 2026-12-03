import type { Joint, Vec3 } from '../../../shared/motion';
import type { JointAssign } from '../model/trackingTypes';

export type PredictionContext = {
  joints: readonly Joint[];
  obsIndex: ReadonlyArray<ReadonlyMap<string, Vec3>>;
};

function pointOf(ctx: PredictionContext, frame: number, obsId: string | null): Vec3 | null {
  if (frame < 0 || obsId === null) return null;
  return ctx.obsIndex[frame]?.get(obsId) ?? null;
}

/**
 * 恒速预测：p̂(t) = p(t-1) + (p(t-1) - p(t-2))。
 * 上一帧留空时回退到再前一帧；两帧都缺则无预测（返回 null，由枚举放宽门限）。
 */
export function predictFrame(
  ctx: PredictionContext,
  frame: number,
  previous: JointAssign | null,
  before: JointAssign | null,
): Map<string, Vec3 | null> {
  const result = new Map<string, Vec3 | null>();
  for (const joint of ctx.joints) {
    const lastId = previous?.[joint.id] ?? null;
    const last = pointOf(ctx, frame - 1, lastId);
    if (!last) {
      const olderId = before?.[joint.id] ?? null;
      result.set(joint.id, pointOf(ctx, frame - 2, olderId));
      continue;
    }
    const older = pointOf(ctx, frame - 2, before?.[joint.id] ?? null);
    if (!older) {
      result.set(joint.id, last);
      continue;
    }
    result.set(joint.id, [
      last[0] + (last[0] - older[0]),
      last[1] + (last[1] - older[1]),
      last[2] + (last[2] - older[2]),
    ]);
  }
  return result;
}

/** 转移代价：实际观测相对预测的残差，鼓励轨迹平滑；留空不惩罚（发射代价已计） */
export function transitionCost(
  ctx: PredictionContext,
  frame: number,
  assign: JointAssign,
  previous: JointAssign | null,
  before: JointAssign | null,
): number {
  if (!previous || frame === 0) return 0;
  const predictions = predictFrame(ctx, frame, previous, before);
  let cost = 0;
  for (const joint of ctx.joints) {
    const obsId = assign[joint.id];
    if (obsId === null) continue;
    const point = pointOf(ctx, frame, obsId);
    const predicted = predictions.get(joint.id);
    if (!point || !predicted) continue;
    const residual = Math.hypot(
      point[0] - predicted[0],
      point[1] - predicted[1],
      point[2] - predicted[2],
    );
    cost += residual * residual;
  }
  return cost;
}
