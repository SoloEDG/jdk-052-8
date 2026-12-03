import type { Vec3 } from '../../../shared/motion';
import type { Lock, ObservationClip, Observation } from '../model/trackingTypes';
import { sampleJoints } from '../../skeleton/model/anatomy';

const TOTAL = 96;

/** 合成一条平滑的全身轨迹，并刻意制造双腕交叉、缺测与无关亮点 */
export function createObservationSample(): { clip: ObservationClip; locks: Lock[] } {
  const frames: { observations: Observation[] }[] = [];
  const frameJointObs = new Map<number, Map<string, string>>();

  const wristPath = (frame: number): { l: Vec3; r: Vec3 } => {
    // 两条腕部轨迹在 F58–F64 真正交叉：沿 x 相向运动并在 F61 几乎重合（间距约 4 cm），
    // 但两条身份轨迹各自平滑延续，能否正确接续取决于能否延伸到后面的已知锚点。
    const baseY = 0.98;
    const baseZ = 0.28;
    // 交叉进度 u：0→1 穿过交叉点（F48 到 F72）
    const u = Math.max(0, Math.min(1, (frame - 48) / 24));
    // 在交叉中心 u=0.5 附近，z/y 偏移都收缩到接近 0，使两腕几乎重合
    const focus = Math.abs(u - 0.5) * 2; // 中心为 0，两端为 1
    const l: Vec3 = [
      -0.42 + 0.84 * u,
      baseY + 0.06 * focus + 0.02 * Math.sin(frame * 0.3),
      baseZ + 0.12 * focus,
    ];
    const r: Vec3 = [
      0.42 - 0.84 * u,
      baseY + 0.06 * focus + 0.025,
      baseZ - 0.12 * focus + 0.015,
    ];
    return { l, r };
  };

  for (let frame = 0; frame < TOTAL; frame += 1) {
    const t = frame / TOTAL;
    const sway = 0.05 * Math.sin(t * Math.PI * 2);
    const pose: Record<string, Vec3> = {
      pelvis: [sway, 0.92, 0],
      spine: [sway, 1.14, 0.02],
      chest: [sway - 0.03, 1.36, 0.03],
      neck: [sway - 0.04, 1.49, 0.05],
      head: [sway - 0.04, 1.66, 0.05],
      shoulder_l: [sway - 0.24, 1.38, 0.02],
      shoulder_r: [sway + 0.18, 1.38, 0.02],
      hip_l: [sway - 0.12, 0.9, 0],
      hip_r: [sway + 0.12, 0.9, 0],
      knee_l: [sway - 0.14, 0.5, 0.08 * Math.sin(t * 6)],
      knee_r: [sway + 0.14, 0.5, -0.08 * Math.sin(t * 6)],
      foot_l: [sway - 0.16, 0.06, 0.12],
      foot_r: [sway + 0.16, 0.06, -0.12],
    };
    const wrists = wristPath(frame);
    pose.elbow_l = [
      (pose.shoulder_l[0] + wrists.l[0]) / 2 - 0.03,
      (pose.shoulder_l[1] + wrists.l[1]) / 2,
      (pose.shoulder_l[2] + wrists.l[2]) / 2,
    ];
    pose.elbow_r = [
      (pose.shoulder_r[0] + wrists.r[0]) / 2 + 0.03,
      (pose.shoulder_r[1] + wrists.r[1]) / 2,
      (pose.shoulder_r[2] + wrists.r[2]) / 2,
    ];
    pose.wrist_l = wrists.l;
    pose.wrist_r = wrists.r;

    // F38–F44 左腕被遮挡（真正缺测）；F80–F83 右肘缺测
    const hidden = (joint: string) =>
      (joint === 'wrist_l' && frame >= 38 && frame <= 44) ||
      (joint === 'elbow_r' && frame >= 80 && frame <= 83);

    const jointToObs = new Map<string, string>();
    let serial = 0;
    const observations: Observation[] = [];
    for (const joint of sampleJoints) {
      if (hidden(joint.id)) continue;
      const id = 'f' + frame + '-' + serial;
      serial += 1;
      observations.push({ id, frame, point: pose[joint.id] });
      jointToObs.set(joint.id, id);
    }
    // 无关亮点：两段时间内各混入 2 个偏离任何关节预测的点
    if ((frame >= 30 && frame <= 34) || (frame >= 63 && frame <= 66)) {
      observations.push({ id: 'clutter-a-' + frame, frame, point: [sway + 0.9, 1.7, -0.7] });
      observations.push({ id: 'clutter-b-' + frame, frame, point: [sway - 0.85, 0.25, 0.6] });
    }
    frames.push({ observations });
    frameJointObs.set(frame, jointToObs);
  }

  const idOf = (frame: number, joint: string) => frameJointObs.get(frame)!.get(joint)!;
  // 早晚标定帧：F2 与 F92 给出全部关节的已确认锚点（实际工作流由人工钉入），
  // 求解器负责在两个锚点帧之间处理交叉、遮挡与无关亮点。
  const anchorFrames = [2, 92];
  const locks: Lock[] = [];
  for (const frame of anchorFrames) {
    for (const joint of sampleJoints) {
      const obsId = frameJointObs.get(frame)!.get(joint.id);
      if (obsId) locks.push({ frame, joint: joint.id, obsId });
    }
  }
  // 双腕交叉的额外人工锁点示例：用户可在交叉前后各钉一次腕对应
  locks.push(
    { frame: 52, joint: 'wrist_l', obsId: idOf(52, 'wrist_l') },
    { frame: 52, joint: 'wrist_r', obsId: idOf(52, 'wrist_r') },
  );

  return { clip: { name: '双腕交叉 · 遮挡观测', fps: 30, joints: sampleJoints, frames }, locks };
}
