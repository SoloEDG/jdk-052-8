import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScanLine, Waypoints } from 'lucide-react';
import { createSampleClip } from '../features/skeleton';
import { TrackingView } from '../features/tracking';
import type { MotionClip } from '../shared/motion';
import { Workspace } from './Workspace';
import './styles.css';

type Mode = 'repair' | 'tracking';

function App() {
  const [take, setTake] = useState(() => ({ clip: createSampleClip(), serial: 0 }));
  const [mode, setMode] = useState<Mode>('tracking');
  function load(clip: MotionClip) {
    setTake(current => ({ clip, serial: current.serial + 1 }));
  }
  return <div className="desk">
    <header className="masthead">
      <div className="brand"><ScanLine size={26} /><strong>Motion Desk</strong></div>
      <h1>动作捕捉数据修整台</h1>
      <div className="mode-switch" role="group" aria-label="工作台模式">
        <button aria-pressed={mode === 'tracking'} onClick={() => setMode('tracking')}>
          <Waypoints size={14} /> 观测归属
        </button>
        <button aria-pressed={mode === 'repair'} onClick={() => setMode('repair')}>
          <ScanLine size={14} /> 骨架修整
        </button>
      </div>
      <span className="clip-summary data">
        {mode === 'repair' && <>{take.clip.fps} FPS <i /> {take.clip.frames.length} FR</>}
      </span>
    </header>
    {mode === 'tracking'
      ? <TrackingView />
      : <Workspace key={take.serial} clip={take.clip} onLoad={load} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
