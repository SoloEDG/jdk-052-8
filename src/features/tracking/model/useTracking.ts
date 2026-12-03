import { useEffect, useMemo, useRef, useState } from 'react';
import { solveTracks, DEFAULT_PARAMS, type SolverParams } from '../lib/solver';
import type {
  CommitMap, CommittedEntry, FrameSolution, LockMap, ObservationClip, SolveResult,
} from './trackingTypes';
import { lockKey } from './trackingTypes';

type Snapshot = { locks: LockMap; commits: CommitMap };

function toMap(locks: LockMap) {
  return new Map(locks);
}

export function useTracking(clip: ObservationClip, initialLocks: LockMap = new Map()) {
  const [locks, setLocks] = useState<LockMap>(() => new Map(initialLocks));
  const [commits, setCommits] = useState<CommitMap>(() => new Map());
  const [params, setParams] = useState<SolverParams>(DEFAULT_PARAMS);
  const [past, setPast] = useState<Snapshot[]>([]);
  const [notice, setNotice] = useState('');
  // 上一次求解结果，仅用于计算“受影响区间”，不参与渲染
  const previousRef = useRef<SolveResult | null>(null);
  const latestRef = useRef<SolveResult | null>(null);

  const solution: SolveResult = useMemo(
    () => solveTracks(clip, locks, commits, previousRef.current, params),
    [clip, locks, commits, params],
  );

  useEffect(() => {
    previousRef.current = latestRef.current;
    latestRef.current = solution;
  }, [solution]);

  function pushHistory(currentLocks: LockMap, currentCommits: CommitMap) {
    setPast(history => [...history.slice(-29), { locks: currentLocks, commits: currentCommits }]);
    previousRef.current = latestRef.current;
  }

  /** 钉一个锁点：强制 (frame, joint) -> obsId，触发所在段前后帧重证 */
  function addLock(frame: number, joint: string, obsId: string) {
    pushHistory(locks, commits);
    const nextLocks = toMap(locks);
    nextLocks.set(lockKey(frame, joint), obsId);
    const nextCommits = new Map(commits);
    nextCommits.set(lockKey(frame, joint), { obsId, status: 'locked' });
    setLocks(nextLocks);
    setCommits(nextCommits);
    setNotice('已补锁点，受影响前后帧已重新求解');
  }

  function removeLock(frame: number, joint: string) {
    const key = lockKey(frame, joint);
    if (!locks.has(key)) return;
    pushHistory(locks, commits);
    const nextLocks = toMap(locks);
    nextLocks.delete(key);
    const nextCommits = new Map(commits);
    nextCommits.delete(key);
    setLocks(nextLocks);
    setCommits(nextCommits);
    setNotice('已移除锁点并重新求解');
  }

  /** 提交：只写入已确定的对应；歧义帧与留空帧不写入 */
  function commitSpan(start: number, end: number) {
    pushHistory(locks, commits);
    const nextCommits = new Map(commits);
    let written = 0;
    let skipped = 0;
    for (let frame = start; frame <= end; frame += 1) {
      const solved: FrameSolution | undefined = solution.frames[frame];
      if (!solved) continue;
      for (const joint of clip.joints) {
        const key = lockKey(frame, joint.id);
        if (nextCommits.has(key)) continue;
        const obsId = solved.assign[joint.id];
        if (obsId === null || solved.ambiguous) {
          skipped += 1;
          continue;
        }
        nextCommits.set(key, { obsId, status: 'confirmed' });
        written += 1;
      }
    }
    setCommits(nextCommits);
    setNotice(written
      ? `已提交 ${written} 条确定对应` + (skipped ? `，${skipped} 条歧义/缺测保留` : '')
      : '选区没有可提交的确定对应');
  }

  function clearCommit(frame: number, joint: string) {
    const key = lockKey(frame, joint);
    if (!commits.has(key) || locks.has(key)) return;
    pushHistory(locks, commits);
    const nextCommits = new Map(commits);
    nextCommits.delete(key);
    setCommits(nextCommits);
    setNotice('已撤回该条对应');
  }

  function undo() {
    const snapshot = past.at(-1);
    if (!snapshot) return;
    previousRef.current = latestRef.current;
    setLocks(snapshot.locks);
    setCommits(snapshot.commits);
    setPast(past.slice(0, -1));
    setNotice('已撤销');
  }

  function entryAt(frame: number, joint: string): CommittedEntry | undefined {
    return commits.get(lockKey(frame, joint));
  }

  return {
    locks, commits, params, setParams, solution, past, notice,
    addLock, removeLock, commitSpan, clearCommit, undo, entryAt,
  };
}
