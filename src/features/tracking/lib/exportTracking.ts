import type { MotionClip } from '../../../shared/motion';
import type {
  CommitMap, ObservationClip, SolveResult,
} from '../model/trackingTypes';
import { lockKey } from '../model/trackingTypes';

type Provenance = {
  frame: number;
  joint: string;
  status: 'locked' | 'confirmed';
  obsId: string;
  observationGroup: string;
  point: [number, number, number];
};

/**
 * 导出：只包含已确定对应（locked / confirmed），其余关节保留 null 缺测。
 * 每条写入都附 obsId 与 observationGroup（观测所在帧的原观测组），可回查来源。
 */
export function buildExport(
  clip: ObservationClip,
  commits: CommitMap,
  solution: SolveResult,
  span?: { start: number; end: number },
): { motion: MotionClip; provenance: Provenance[] } {
  const start = span?.start ?? 0;
  const end = span?.end ?? clip.frames.length - 1;
  const provenance: Provenance[] = [];
  const frames = Array.from({ length: end - start + 1 }, (_, offset) => {
    const frame = start + offset;
    const pose: Record<string, [number, number, number] | null> = {};
    for (const joint of clip.joints) {
      const entry = commits.get(lockKey(frame, joint.id));
      if (!entry || entry.obsId === null || entry.status === 'missing') {
        pose[joint.id] = null;
        continue;
      }
      const observation = clip.frames[frame].observations.find(obs => obs.id === entry.obsId);
      if (!observation) {
        pose[joint.id] = null;
        continue;
      }
      pose[joint.id] = [...observation.point];
      provenance.push({
        frame,
        joint: joint.id,
        status: entry.status,
        obsId: entry.obsId,
        observationGroup: 'frame-' + frame + '/observations',
        point: [...observation.point],
      });
    }
    return pose;
  });

  const motion: MotionClip = {
    name: clip.name.slice(0, 110) + ' · 归属',
    fps: clip.fps,
    joints: clip.joints,
    frames,
  };
  return { motion, provenance };
}

export function downloadTrackingExport(
  clip: ObservationClip,
  commits: CommitMap,
  solution: SolveResult,
  span?: { start: number; end: number },
) {
  const { motion, provenance } = buildExport(clip, commits, solution, span);
  const payload = {
    format: 'motion-desk/tracking-1',
    name: motion.name,
    fps: motion.fps,
    joints: motion.joints,
    frames: motion.frames,
    provenance,
    solver: {
      ambiguousFrames: solution.frames.filter(frame => frame.ambiguous).map(frame => frame.frame),
      irrelevantObservations: solution.frames.flatMap(frame =>
        frame.irrelevant.map(obsId => ({ frame: frame.frame, obsId }))),
    },
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = clip.name.replace(/[\\/:*?"<>|]/g, '_') +
    (span ? '-F' + span.start + '-F' + span.end : '-tracking') + '.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}
