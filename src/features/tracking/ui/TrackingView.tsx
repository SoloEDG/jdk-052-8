import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, FileUp, Layers, Pause, Play, ChevronFirst, ChevronLast, Download } from 'lucide-react';
import { decodeObservationClip } from '../lib/decodeObservations';
import { createObservationSample } from '../lib/sampleObservations';
import { downloadTrackingExport } from '../lib/exportTracking';
import { findAmbiguityIntervals, lockedJointIds } from '../lib/solver';
import { useTracking } from '../model/useTracking';
import type { Lock, ObservationClip } from '../model/trackingTypes';
import { frameLabel, timecode } from '../../transport/lib/timecode';
import { TrackingCanvas, type CameraView } from './TrackingCanvas';
import { InspectionPanel } from './InspectionPanel';
import { LockPanel } from './LockPanel';

type Loaded = { clip: ObservationClip; locks: Lock[]; serial: number };

export function TrackingView() {
  const [loaded, setLoaded] = useState<Loaded>(() => {
    const sample = createObservationSample();
    return { ...sample, serial: 0 };
  });
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [selectedJoint, setSelectedJoint] = useState('wrist_l');
  const [selectedObs, setSelectedObs] = useState<string | null>(null);
  const [highlightObs, setHighlightObs] = useState<string | null>(null);
  const [view, setView] = useState<CameraView>('front');
  const [span, setSpan] = useState<{ start: number; end: number } | null>(null);
  const [importError, setImportError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  const tracking = useTracking(
    loaded.clip,
    useMemo(() => new Map(loaded.locks.map(lock => [lock.frame + ':' + lock.joint, lock.obsId])), [loaded]),
  );

  const total = loaded.clip.frames.length;
  const seek = (next: number) => {
    setPlaying(false);
    setFrame(Math.max(0, Math.min(total - 1, Math.round(next))));
  };

  useEffect(() => {
    if (!playing) return;
    let request = 0;
    let last = performance.now();
    const tick = (now: number) => {
      if (now - last >= 1000 / loaded.clip.fps) {
        last = now;
        setFrame(current => (current + 1) % total);
      }
      request = requestAnimationFrame(tick);
    };
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [playing, loaded.clip.fps, total]);

  const togglePlay = () => setPlaying(value => !value);

  const loadFile = async (file: File) => {
    try {
      if (file.size > 40 * 1024 * 1024) throw new Error('文件超过 40 MB');
      const decoded = decodeObservationClip(await file.text());
      setPlaying(false);
      setFrame(0);
      setSpan(null);
      setSelectedObs(null);
      setLoaded({ ...decoded, serial: loaded.serial + 1 });
      setImportError('');
    } catch (cause) {
      setImportError(cause instanceof SyntaxError ? '文件不是有效的 JSON' : String((cause as Error).message));
    }
  };

  const intervals = findAmbiguityIntervals(tracking.solution, tracking.params);
  const solved = tracking.solution.frames[frame];
  const laneMarkers = useMemo(() => {
    const markers: Array<{ start: number; end: number; kind: string; key: string }> = [];
    intervals.forEach(interval => markers.push({
      start: interval.start, end: interval.end, kind: 'ambiguous', key: 'a-' + interval.id,
    }));
    tracking.solution.frames.forEach(item => {
      if (item.irrelevant.length) markers.push({ start: item.frame, end: item.frame, kind: 'irrelevant', key: 'i-' + item.frame });
      const trueMissing = Object.values(item.missing).some(kind => kind === 'true-missing');
      if (trueMissing) markers.push({ start: item.frame, end: item.frame, kind: 'missing', key: 'm-' + item.frame });
    });
    return markers;
  }, [intervals, tracking.solution]);

  const lockedFrames = [...new Set([...tracking.locks.keys()].map(key => Number(key.split(':')[0])))];

  return (
    <div className="tracking-view" key={loaded.serial}>
      <section className="tracking-main">
        <div className="tracking-toolbar">
          <div className="take-meta">
            <Layers size={15} />
            <b>{loaded.clip.name}</b>
            <span className="data">{total} FR / {loaded.clip.fps} FPS</span>
            <span className="data">观测 {loaded.clip.frames.reduce((sum, item) => sum + item.observations.length, 0)}</span>
          </div>
          <div className="toolbar-actions">
            <div className="view-modes" role="group" aria-label="投影方向">
              {([['front', '正视'], ['top', '俯视'], ['side', '侧视']] as const).map(([key, label]) => (
                <button key={key} aria-pressed={view === key} onClick={() => setView(key)}>
                  <Camera size={12} /> {label}
                </button>
              ))}
            </div>
            <button className="button quiet" onClick={() => fileInput.current?.click()}>
              <FileUp size={14} /> 导入逐帧观测
            </button>
            <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={event => {
              const file = event.currentTarget.files?.[0];
              if (file) void loadFile(file);
              event.currentTarget.value = '';
            }} />
            <button className="button export"
              onClick={() => downloadTrackingExport(loaded.clip, tracking.commits, tracking.solution,
                span ?? undefined)}>
              <Download size={14} /> 导出归属
            </button>
          </div>
        </div>
        {importError && <p role="alert" className="error import-error">{importError}</p>}

        <div className="tracking-layout">
          <div className="canvas-column">
            <TrackingCanvas clip={loaded.clip} solution={tracking.solution} locks={tracking.locks}
              frame={frame} selectedJoint={selectedJoint} view={view}
              highlightObs={highlightObs ?? selectedObs}
              onPickObservation={obsId => setSelectedObs(current => current === obsId ? null : obsId)} />
            <div className="frame-controls">
              <button className="icon-button" aria-label="上一帧" onClick={() => seek(frame - 1)}><ChevronFirst size={17} /></button>
              <button className="play-button" aria-label={playing ? '暂停' : '播放'} onClick={togglePlay}>
                {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
              </button>
              <button className="icon-button" aria-label="下一帧" onClick={() => seek(frame + 1)}><ChevronLast size={17} /></button>
              <span className="data time-readout">{timecode(frame, loaded.clip.fps)} · {frameLabel(frame)}</span>
              {solved?.locked && <span className="tag lock-tag">本帧含锁点（{lockedJointIds(tracking.locks, frame).join('、')}）</span>}
              {solved?.ambiguous && <span className="tag amb-tag">歧义帧 Δ {solved.margin.toFixed(3)}</span>}
            </div>
            <TrackingTimeline total={total} frame={frame} span={span} markers={laneMarkers}
              lockedFrames={lockedFrames} onSeek={seek} onSelect={setSpan} />
          </div>

          <aside className="joint-rail" aria-label="关节选择">
            {loaded.clip.joints.map(joint => {
              const missingKind = solved?.missing[joint.id] ?? 'none';
              const obsId = solved?.assign[joint.id];
              const entry = tracking.entryAt(frame, joint.id);
              return (
                <button key={joint.id} className={'joint-pill ' + (joint.id === selectedJoint ? 'active' : '')}
                  aria-pressed={joint.id === selectedJoint} onClick={() => setSelectedJoint(joint.id)}>
                  <span>{joint.name}</span>
                  {entry?.status === 'locked' && <i className="pill-lock" title="已锁" />}
                  {entry?.status === 'confirmed' && <i className="pill-confirmed" title="已提交" />}
                  {obsId === null && <i className={'pill-missing ' + missingKind} title="缺测" />}
                </button>
              );
            })}
          </aside>
        </div>

        <InspectionPanel clip={loaded.clip} solution={tracking.solution} frame={frame}
          selectedJoint={selectedJoint} highlightObs={highlightObs ?? selectedObs}
          onHighlight={id => { setHighlightObs(id); if (id) setSelectedObs(id); }}
          onSeek={seek} />
      </section>

      <LockPanel clip={loaded.clip} tracking={tracking} frame={frame}
        selectedJoint={selectedJoint} selectedObs={selectedObs}
        span={span ?? { start: 0, end: total - 1 }}
        onSeek={seek}
        onInspectInterval={interval => { setSpan({ start: interval.start, end: interval.end }); seek(interval.start); }} />
    </div>
  );
}

function TrackingTimeline({ total, frame, span, markers, lockedFrames, onSeek, onSelect }: {
  total: number; frame: number; span: { start: number; end: number } | null;
  markers: Array<{ start: number; end: number; kind: string; key: string }>;
  lockedFrames: number[];
  onSeek: (frame: number) => void;
  onSelect: (span: { start: number; end: number }) => void;
}) {
  const drag = useRef<number | null>(null);
  const denominator = Math.max(1, total - 1);
  const percent = (index: number) => (index / denominator * 100) + '%';
  return (
    <div className="tracking-timeline">
      <div className="lane" onPointerDown={event => {
        if (event.button !== 0) return;
        const box = event.currentTarget.getBoundingClientRect();
        const next = Math.round((event.clientX - box.left) / box.width * denominator);
        drag.current = next;
        event.currentTarget.setPointerCapture(event.pointerId);
        onSelect({ start: next, end: next });
        onSeek(next);
      }} onPointerMove={event => {
        if (drag.current === null) return;
        const box = event.currentTarget.getBoundingClientRect();
        const next = Math.max(0, Math.min(total - 1,
          Math.round((event.clientX - box.left) / box.width * denominator)));
        onSelect({ start: drag.current, end: next });
      }} onLostPointerCapture={() => { drag.current = null; }}>
        {span && <div className="selection"
          style={{ left: percent(span.start), right: percent(total - 1 - span.end) }} />}
        {markers.map(marker => (
          <div key={marker.key} className={'lane-marker ' + marker.kind}
            style={{ left: percent(marker.start), width: 'max(3px,' + percent(Math.max(0, marker.end - marker.start)) + ')' }} />
        ))}
        {lockedFrames.map(locked => (
          <div key={'lock-' + locked} className="lane-marker locked" style={{ left: percent(locked) }} />
        ))}
        <div className="playhead" style={{ left: percent(frame) }} />
      </div>
      <div className="lane-legend data">
        <span><i className="swatch ambiguous" />歧义</span>
        <span><i className="swatch irrelevant" />无关点</span>
        <span><i className="swatch missing" />真缺测</span>
        <span><i className="swatch locked" />锁点</span>
      </div>
    </div>
  );
}
