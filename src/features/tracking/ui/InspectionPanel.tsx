import { useMemo } from 'react';
import { ArrowLeftRight, Crosshair, Eye, SearchX, Unlink } from 'lucide-react';
import type { Joint } from '../../../shared/motion';
import type {
  FrameSolution, ObservationClip, SolveResult,
} from '../model/trackingTypes';
import { jointColor } from './TrackingCanvas';

type Props = {
  clip: ObservationClip;
  solution: SolveResult;
  frame: number;
  selectedJoint: string;
  highlightObs: string | null;
  onHighlight: (obsId: string | null) => void;
  onSeek: (frame: number) => void;
};

const missingLabels = {
  none: '已归属',
  'true-missing': '真正缺测（帧内无近邻候选）',
  'gap-with-candidate': '留空：帧内有候选但代价不足',
} as const;

export function InspectionPanel({
  clip, solution, frame, selectedJoint, highlightObs, onHighlight, onSeek,
}: Props) {
  const solved: FrameSolution | undefined = solution.frames[frame];
  const obsIndex = useMemo(
    () => new Map(clip.frames[frame].observations.map(obs => [obs.id, obs])),
    [clip, frame],
  );
  const ownerByObs = useMemo(() => {
    const map = new Map<string, string>();
    if (!solved) return map;
    clip.joints.forEach(joint => {
      const obsId = solved.assign[joint.id];
      if (obsId) map.set(obsId, joint.id);
    });
    return map;
  }, [solved, clip, frame]);

  const jointName = (id: string) => clip.joints.find(joint => joint.id === id)?.name ?? id;

  return (
    <div className="inspection">
      <div className="inspection-col">
        <div className="inspection-head"><Eye size={14} /><h3>观测与缺测</h3>
          <span className="data">{clip.frames[frame].observations.length} 点</span></div>
        <div className="inspection-body">
          {clip.frames[frame].observations.map(obs => {
            const owner = ownerByObs.get(obs.id);
            const irrelevant = solved?.irrelevant.includes(obs.id);
            const unused = solved?.unused.includes(obs.id);
            return (
              <button key={obs.id}
                className={'obs-row ' + (highlightObs === obs.id ? 'active' : '')}
                onMouseEnter={() => onHighlight(obs.id)} onMouseLeave={() => onHighlight(null)}
                onClick={() => onHighlight(highlightObs === obs.id ? null : obs.id)}>
                <span className="obs-id data">{obs.id}</span>
                <span className="obs-meta">
                  {owner
                    ? <><i className="dot" style={{ background: jointColor(clip.joints, owner) }} />{jointName(owner)}</>
                    : irrelevant
                      ? <span className="tag irrelevant"><SearchX size={12} />无关亮点</span>
                      : unused
                        ? <span className="tag unused"><Unlink size={12} />未占用</span>
                        : <span className="tag">—</span>}
                </span>
                <span className="data coords">
                  {obs.point.map(v => v.toFixed(2)).join(' / ')}
                </span>
              </button>
            );
          })}
          <div className="inspection-sub">关节缺测判定</div>
          {clip.joints.map(joint => {
            const kind = solved?.missing[joint.id] ?? 'none';
            if (kind === 'none') return null;
            return (
              <div key={joint.id} className={'missing-row ' + kind}>
                <Crosshair size={12} />
                <b>{joint.name}</b>
                <span>{missingLabels[kind]}</span>
              </div>
            );
          })}
          {clip.joints.every(joint => (solved?.missing[joint.id] ?? 'none') === 'none') &&
            <p className="empty">本帧无缺测关节</p>}
        </div>
      </div>

      <div className="inspection-col">
        <div className="inspection-head"><ArrowLeftRight size={14} /><h3>候选连线与归属变化</h3></div>
        <div className="inspection-body">
          <div className="inspection-sub">当前关节：{jointName(selectedJoint)}</div>
          {solved && (
            <JointCandidates clip={clip} solved={solved} frame={frame}
              selectedJoint={selectedJoint} highlightObs={highlightObs} onHighlight={onHighlight} />
          )}
          <div className="inspection-sub">与上一帧的归属变化</div>
          {solved?.changes.length ? solved.changes.map(jointId => (
            <ChangeRow key={jointId} clip={clip} solution={solution} frame={frame} jointId={jointId}
              onSeek={onSeek} />
          )) : <p className="empty">归属与上一帧一致</p>}
          <div className="inspection-sub">竞争解释</div>
          {solved?.rivalDiffers
            ? <p className="rival warn">存在另一条等距解释，且分配不同 —— 需锁点决定走向</p>
            : solved?.ambiguous
              ? <p className="rival warn">帧内代价裕度偏小（Δ={solved.margin.toFixed(3)}），建议人工确认</p>
              : <p className="rival ok">次优解释与当前选择一致，结论稳定</p>}
        </div>
      </div>
    </div>
  );
}

function JointCandidates({ clip, solved, frame, selectedJoint, highlightObs, onHighlight }: {
  clip: ObservationClip; solved: FrameSolution; frame: number; selectedJoint: string;
  highlightObs: string | null; onHighlight: (id: string | null) => void;
}) {
  const obsIndex = new Map(clip.frames[frame].observations.map(obs => [obs.id, obs]));
  const chosen = solved.assign[selectedJoint];
  const rows = clip.frames[frame].observations
    .map(obs => ({ obs, chosen: obs.id === chosen }))
    .sort((a, b) => Number(b.chosen) - Number(a.chosen));
  return <>
    {rows.map(({ obs, chosen: isChosen }) => (
      <button key={obs.id}
        className={'candidate-row ' + (isChosen ? 'chosen' : '') + (highlightObs === obs.id ? ' active' : '')}
        onMouseEnter={() => onHighlight(obs.id)} onMouseLeave={() => onHighlight(null)}>
        <span className="data obs-id">{obs.id}</span>
        <span className="candidate-state">
          {isChosen ? <><i className="dot" style={{ background: jointColor(clip.joints, selectedJoint) }} />当前归属</>
            : '备选观测'}
        </span>
        <span className="data coords">{obs.point.map(v => v.toFixed(2)).join(' / ')}</span>
      </button>
    ))}
    {chosen === null && <p className="rival warn">该关节本帧留空（允许短时缺测）</p>}
  </>;
}

function ChangeRow({ clip, solution, frame, jointId, onSeek }: {
  clip: { joints: readonly Joint[] }; solution: SolveResult; frame: number; jointId: string;
  onSeek: (frame: number) => void;
}) {
  const current = solution.frames[frame]?.assign[jointId] ?? null;
  const previous = solution.frames[frame - 1]?.assign[jointId] ?? null;
  const name = clip.joints.find(joint => joint.id === jointId)?.name ?? jointId;
  return (
    <button className="change-row" onClick={() => frame > 0 && onSeek(frame - 1)}>
      <b>{name}</b>
      <span className="data link-pair">{previous ?? '∅'} → {current ?? '∅'}</span>
    </button>
  );
}
