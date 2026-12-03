import { useMemo, useRef, useState } from 'react';
import type { Joint, Vec3 } from '../../../shared/motion';
import type {
  FrameSolution, LockMap, ObservationClip, SolveResult,
} from '../model/trackingTypes';
import { lockKey } from '../model/trackingTypes';
import { lockedJointIds } from '../lib/solver';

export type CameraView = 'front' | 'top' | 'side';

type Props = {
  clip: ObservationClip;
  solution: SolveResult;
  locks: LockMap;
  frame: number;
  selectedJoint: string;
  view: CameraView;
  highlightObs: string | null;
  onPickObservation: (obsId: string) => void;
};

const JOINT_COLORS = ['#a5e9d4', '#f0a38f', '#e5cb80', '#9db7f0', '#c6adf0', '#8fd6c8', '#f0c48f'];

export function jointColor(joints: readonly Joint[], jointId: string) {
  const index = joints.findIndex(joint => joint.id === jointId);
  return JOINT_COLORS[Math.max(0, index) % JOINT_COLORS.length];
}

const axes: Record<CameraView, [number, number]> = {
  front: [0, 1],
  top: [0, 2],
  side: [2, 1],
};

export function projectPoint(point: Vec3, view: CameraView): [number, number] {
  const [ax, ay] = axes[view];
  return [point[ax], point[ay]];
}

export function TrackingCanvas({
  clip, solution, locks, frame, selectedJoint, view, highlightObs,
  onPickObservation,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<string | null>(null);
  const frameData = clip.frames[frame];
  const solved: FrameSolution | undefined = solution.frames[frame];

  const bounds = useMemo(() => {
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    clip.frames.forEach(item => item.observations.forEach(obs => {
      const [x, y] = projectPoint(obs.point, view);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }));
    if (!Number.isFinite(minX)) return { minX: -1, maxX: 1, minY: -1, maxY: 1 };
    return { minX, maxX, minY, maxY };
  }, [clip, view]);

  const width = 760;
  const height = 520;
  const pad = 46;
  const spanX = Math.max(0.2, bounds.maxX - bounds.minX);
  const spanY = Math.max(0.2, bounds.maxY - bounds.minY);
  const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
  const project = (point: Vec3): [number, number] => {
    const [x, y] = projectPoint(point, view);
    return [
      pad + (x - bounds.minX) * scale,
      height - pad - (y - bounds.minY) * scale,
    ];
  };

  const obsIndex = new Map(frameData.observations.map(obs => [obs.id, obs]));
  const lockedHere = lockedJointIds(locks, frame);
  const pointOf = (obsId: string | null | undefined) => {
    if (!obsId) return null;
    const obs = obsIndex.get(obsId);
    return obs ? project(obs.point) : null;
  };

  // 候选连线：选中关节本帧除已归属外的全部观测，直接随帧计算
  const candidateLinks = solved
    ? frameData.observations
      .filter(obs => obs.id !== solved.assign[selectedJoint])
      .map(obs => ({ id: obs.id, xy: project(obs.point) }))
    : [];

  const selectedAssigned = solved?.assign[selectedJoint] ?? null;
  const selectedXY = pointOf(selectedAssigned);

  return (
    <div className="tracking-canvas" ref={host}>
      <svg viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label="观测归属画布">
        <rect x={0} y={0} width={width} height={height} fill="#1c2121" />
        {Array.from({ length: 9 }, (_, index) => {
          const x = pad + index * (width - pad * 2) / 8;
          return <line key={'v' + index} x1={x} y1={pad} x2={x} y2={height - pad} stroke="#2a3230" strokeWidth={1} />;
        })}
        {Array.from({ length: 7 }, (_, index) => {
          const y = pad + index * (height - pad * 2) / 6;
          return <line key={'h' + index} x1={pad} y1={y} x2={width - pad} y2={y} stroke="#2a3230" strokeWidth={1} />;
        })}

        {/* 骨段连线（只画父子都有归属的） */}
        {clip.joints.map(joint => {
          if (!joint.parent || !solved) return null;
          const a = pointOf(solved.assign[joint.id] ?? null);
          const b = joint.parent ? pointOf(solved.assign[joint.parent] ?? null) : null;
          if (!a || !b) return null;
          const active = joint.id === selectedJoint || joint.parent === selectedJoint;
          return <line key={'bone-' + joint.id} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
            stroke={active ? jointColor(clip.joints, selectedJoint) : '#5c716c'}
            strokeWidth={active ? 2.4 : 1.4} strokeOpacity={active ? 0.95 : 0.7} />;
        })}

        {/* 选中关节的候选观测连线 */}
        {selectedXY && candidateLinks.map(link => (
          <line key={'cand-' + link.id} x1={selectedXY[0]} y1={selectedXY[1]}
            x2={link.xy[0]} y2={link.xy[1]} stroke="#e5cb80" strokeWidth={1}
            strokeDasharray="4 4" strokeOpacity={highlightObs === link.id ? 0.9 : 0.28} />
        ))}

        {/* 观测点 */}
        {frameData.observations.map(obs => {
          const [x, y] = project(obs.point);
          const ownerJoint = solved
            ? clip.joints.find(joint => solved.assign[joint.id] === obs.id)
            : undefined;
          const isIrrelevant = solved?.irrelevant.includes(obs.id);
          const isUnused = solved?.unused.includes(obs.id);
          const isHover = hover === obs.id || highlightObs === obs.id;
          const fill = ownerJoint ? jointColor(clip.joints, ownerJoint.id)
            : isIrrelevant ? '#6b7170' : isUnused ? '#b98ef0' : '#6b7170';
          return (
            <g key={obs.id} className="obs-dot"
              onMouseEnter={() => setHover(obs.id)} onMouseLeave={() => setHover(null)}
              onClick={() => onPickObservation(obs.id)}>
              {isIrrelevant && <circle cx={x} cy={y} r={9} fill="none" stroke="#6b7170" strokeDasharray="2 3" />}
              <circle cx={x} cy={y} r={isHover ? 7.5 : 5.5} fill={fill}
                fillOpacity={ownerJoint ? 0.95 : 0.55}
                stroke={isHover ? '#ffffff' : ownerJoint ? '#101515' : '#2a302f'} strokeWidth={1.4} />
              {(isHover || highlightObs === obs.id) && (
                <text x={x + 10} y={y - 8} fill="#ecece4" fontSize={11} className="data">{obs.id}</text>
              )}
            </g>
          );
        })}

        {/* 锁点描边 */}
        {lockedHere.map(jointId => {
          const obsId = locks.get(lockKey(frame, jointId));
          const xy = pointOf(obsId);
          if (!xy) return null;
          return <circle key={'lock-' + jointId} cx={xy[0]} cy={xy[1]} r={10}
            fill="none" stroke="#e5cb80" strokeWidth={2} />;
        })}

        {/* 关节标签 */}
        {solved && clip.joints.map(joint => {
          const xy = pointOf(solved.assign[joint.id]);
          if (!xy) return null;
          return <text key={'label-' + joint.id} x={xy[0] + 8} y={xy[1] + 14}
            fontSize={joint.id === selectedJoint ? 12 : 10}
            fill={joint.id === selectedJoint ? jointColor(clip.joints, joint.id) : '#93a09c'}>
            {joint.name}
          </text>;
        })}
      </svg>

      <div className="canvas-legend">
        <span><i style={{ background: jointColor(clip.joints, selectedJoint) }} />归属观测</span>
        <span><i style={{ background: '#b98ef0' }} />未占用候选</span>
        <span><i style={{ background: '#6b7170' }} />疑似无关点</span>
        <span><i className="lock-swatch" />锁点</span>
      </div>
    </div>
  );
}
