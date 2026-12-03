import type { Joint, Vec3 } from '../../../shared/motion';
import type { Lock, Observation, ObservationClip } from '../model/trackingTypes';

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteVec = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 &&
  value.every(number => typeof number === 'number' && Number.isFinite(number));

/**
 * 观测片段格式 motion-desk/observations-1：
 * 每帧只含无标签观测（允许空数组 = 全缺测），可附 locks 作为已确认锚点。
 * 观测缺 id 时按 f{帧}-{序号} 生成稳定 id。
 */
export function decodeObservationClip(text: string): { clip: ObservationClip; locks: Lock[] } {
  const payload: unknown = JSON.parse(text);
  if (!record(payload) || payload.format !== 'motion-desk/observations-1' ||
      typeof payload.name !== 'string' || !payload.name.trim() || payload.name.length > 120 ||
      typeof payload.fps !== 'number' || !Number.isInteger(payload.fps) ||
      payload.fps < 1 || payload.fps > 120 ||
      !Array.isArray(payload.joints) || !payload.joints.length || payload.joints.length > 120 ||
      !Array.isArray(payload.frames) || !payload.frames.length || payload.frames.length > 30000) {
    throw new Error('文件规格不符');
  }

  const ids = new Set<string>();
  const joints: Joint[] = payload.joints.map((joint: unknown) => {
    if (!record(joint) || typeof joint.id !== 'string' || !/^[a-zA-Z0-9_-]{1,50}$/.test(joint.id) ||
        ids.has(joint.id) || typeof joint.name !== 'string' || joint.name.length > 80 ||
        (joint.parent !== null && (typeof joint.parent !== 'string' || !ids.has(joint.parent)))) {
      throw new Error('骨架含重复标识或无效的父关节');
    }
    ids.add(joint.id);
    return { id: joint.id, name: joint.name, parent: joint.parent };
  });
  if (joints.filter(joint => joint.parent === null).length !== 1) {
    throw new Error('骨架需要一个根关节');
  }

  const frames = payload.frames.map((frame: unknown, frameIndex) => {
    if (!record(frame) || !Array.isArray(frame.observations) || frame.observations.length > 400) {
      throw new Error('第 ' + frameIndex + ' 帧观测无效');
    }
    const localIds = new Set<string>();
    const observations: Observation[] = frame.observations.map((raw: unknown, index) => {
      if (!record(raw) || !isFiniteVec(raw.point)) {
        throw new Error('第 ' + frameIndex + ' 帧含无效观测坐标');
      }
      const given = typeof raw.id === 'string' && raw.id.length <= 60 ? raw.id : 'f' + frameIndex + '-' + index;
      const id = localIds.has(given) ? given + '-' + index : given;
      if (localIds.has(id)) throw new Error('第 ' + frameIndex + ' 帧观测 id 重复');
      localIds.add(id);
      return { id, frame: frameIndex, point: [raw.point[0], raw.point[1], raw.point[2]] };
    });
    return { observations };
  });

  const locks: Lock[] = [];
  if (payload.locks !== undefined) {
    if (!Array.isArray(payload.locks) || payload.locks.length > 5000) throw new Error('锁点数据无效');
    const lockKeys = new Set<string>();
    for (const raw of payload.locks) {
      if (!record(raw) || typeof raw.frame !== 'number' || !Number.isInteger(raw.frame) ||
          raw.frame < 0 || raw.frame >= frames.length ||
          typeof raw.joint !== 'string' || !ids.has(raw.joint) ||
          typeof raw.obsId !== 'string') {
        throw new Error('锁点引用无效');
      }
      if (!frames[raw.frame].observations.some(obs => obs.id === raw.obsId)) {
        throw new Error('F' + raw.frame + ' 锁点观测不存在');
      }
      const key = raw.frame + ':' + raw.joint;
      if (lockKeys.has(key)) throw new Error('同一帧同一关节存在重复锁点');
      lockKeys.add(key);
      locks.push({ frame: raw.frame, joint: raw.joint, obsId: raw.obsId });
    }
  }

  return {
    clip: { name: payload.name, fps: payload.fps, joints, frames },
    locks,
  };
}
