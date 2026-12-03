import { Anchor, CheckCircle2, Lock, Pin, Undo2, Unlock } from 'lucide-react';
import type { ObservationClip } from '../model/trackingTypes';
import { findAmbiguityIntervals, type SolverParams } from '../lib/solver';
import type { useTracking } from '../model/useTracking';
import { frameLabel } from '../../transport/lib/timecode';
import type { AmbiguityInterval } from '../model/trackingTypes';

type Props = {
  clip: ObservationClip;
  tracking: ReturnType<typeof useTracking>;
  frame: number;
  selectedJoint: string;
  selectedObs: string | null;
  span: { start: number; end: number };
  onSeek: (frame: number) => void;
  onInspectInterval: (interval: AmbiguityInterval) => void;
};

export function LockPanel({ clip, tracking, frame, selectedJoint, selectedObs, span, onSeek, onInspectInterval }: Props) {
  const { locks, solution, commits, params } = tracking;
  const intervals: AmbiguityInterval[] = findAmbiguityIntervals(solution, params as SolverParams);
  const jointName = (id: string) => clip.joints.find(joint => joint.id === id)?.name ?? id;
  const lockList = [...locks.entries()]
    .map(([key, obsId]) => {
      const [frameText, joint] = key.split(':');
      return { frame: Number(frameText), joint, obsId, key };
    })
    .sort((a, b) => a.frame - b.frame);

  return (
    <div className="lock-panel">
      <section className="lock-card">
        <div className="panel-heading"><Pin size={15} /><h2>锁点工作台</h2>
          <button className="icon-button" title="撤销" aria-label="撤销" disabled={!tracking.past.length}
            onClick={tracking.undo}><Undo2 size={14} /></button>
        </div>
        <div className="lock-body">
          <div className="lock-scope">
            <span>{jointName(selectedJoint)}</span>
            <span className="data">{frameLabel(frame)} · {selectedObs ? '观测 ' + selectedObs : '未选观测'}</span>
          </div>
          <button className="button primary" disabled={!selectedObs}
            onClick={() => selectedObs && tracking.addLock(frame, selectedJoint, selectedObs)}>
            <Lock size={14} /> 钉住当前关节对应
          </button>
          <button className="button quiet"
            onClick={() => tracking.removeLock(frame, selectedJoint)}>
            <Unlock size={14} /> 移除本帧该关节锁点
          </button>
          <div className="lock-hint">
            <Anchor size={13} />
            锁点会强制该帧归属，并对所在段的前后帧重新求解；交叉帧两条解释等距时，用锁点选择能延续到后续锚点的一条。
          </div>
          <div role="status" className="repair-status">{tracking.notice}</div>
          {solution.affected && (
            <div className="affected-banner">
              最近重证区间：{frameLabel(solution.affected.start)} – {frameLabel(solution.affected.end)}
            </div>
          )}
        </div>
      </section>

      <section className="lock-card">
        <div className="panel-heading"><CheckCircle2 size={15} /><h2>提交与导出</h2></div>
        <div className="lock-body">
          <div className="lock-scope">
            <span className="data">选区 {frameLabel(span.start)}–{frameLabel(span.end)}</span>
            <span className="data">已确定 {commits.size}</span>
          </div>
          <button className="button primary" onClick={() => tracking.commitSpan(span.start, span.end)}>
            只提交已确定对应
          </button>
          <p className="lock-hint">歧义帧与留空帧不会被提交；导出时保留 null 缺测，并为每条对应记录来源观测 id 与观测组。</p>
        </div>
      </section>

      <section className="lock-card intervals">
        <div className="panel-heading"><Anchor size={15} /><h2>疑难区间</h2>
          <span className="count data">{intervals.length}</span></div>
        <div className="interval-list">
          {intervals.map(interval => (
            <button key={interval.id} className="interval-row"
              onClick={() => onInspectInterval(interval)}>
              <b className="data">{frameLabel(interval.start)}–{frameLabel(interval.end)}</b>
              <span>{interval.frames.length} 帧歧义{interval.swapped ? ' · 含交换解释' : ''}</span>
            </button>
          ))}
          {!intervals.length && <p className="empty">没有检测到疑难区间</p>}
        </div>
      </section>

      <section className="lock-card intervals">
        <div className="panel-heading"><Lock size={15} /><h2>全部锁点</h2>
          <span className="count data">{lockList.length}</span></div>
        <div className="interval-list">
          {lockList.map(item => (
            <button key={item.key} className="interval-row lock-row"
              onClick={() => onSeek(item.frame)}>
              <b className="data">{frameLabel(item.frame)}</b>
              <span>{jointName(item.joint)} ← {item.obsId}</span>
            </button>
          ))}
          {!lockList.length && <p className="empty">还没有锁点，可在早晚帧先钉住已确认对应</p>}
        </div>
      </section>
    </div>
  );
}
