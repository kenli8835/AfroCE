import { useEffect, useRef, useState } from 'react';

export interface ArchiveSeqNavProps {
  readonly seqBadgeText: string;
  readonly currentSeqNo?: number;
  readonly latestSeqNo?: number;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly canJump: boolean;
  readonly canJumpLatest: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onJumpToSeq: (seqNo: number) => void;
  readonly onJumpLatest: () => void;
  readonly testIdPrefix: string;
}

export function ArchiveSeqNav({
  seqBadgeText,
  currentSeqNo,
  latestSeqNo,
  canPrev,
  canNext,
  canJump,
  canJumpLatest,
  onPrev,
  onNext,
  onJumpToSeq,
  onJumpLatest,
  testIdPrefix,
}: ArchiveSeqNavProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function openEdit() {
    if (!canJump) return;
    setDraft(currentSeqNo !== undefined ? String(currentSeqNo) : '');
    setEditing(true);
  }

  function commitEdit() {
    setEditing(false);
    const cleaned = draft.trim().replace(/^#+/, '');
    if (!cleaned) return;
    const parsed = Number.parseInt(cleaned, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    if (parsed === currentSeqNo) return;
    onJumpToSeq(parsed);
  }

  return (
    <>
      <button
        type="button"
        data-testid={`${testIdPrefix}-prev`}
        title="上一测试序号"
        disabled={!canPrev}
        onClick={onPrev}
        className="ce-pg-arrow"
      >
        <svg viewBox="0 0 20 20" fill="currentColor">
          <path d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" />
        </svg>
      </button>
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="numeric"
          data-testid={`${testIdPrefix}-seq-input`}
          className="ce-seq-input"
          value={draft}
          placeholder="序号"
          aria-label="输入测试序号并回车跳转"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitEdit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className={`ce-seq-badge${canJump ? ' is-clickable' : ''}`}
          data-testid={`${testIdPrefix}-sequence`}
          disabled={!canJump}
          title={canJump ? '点击输入序号并回车跳转' : seqBadgeText}
          onClick={openEdit}
        >
          {seqBadgeText}
        </button>
      )}
      <button
        type="button"
        data-testid={`${testIdPrefix}-next`}
        title="下一测试序号"
        disabled={!canNext}
        onClick={onNext}
        className="ce-pg-arrow"
      >
        <svg viewBox="0 0 20 20" fill="currentColor">
          <path d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" />
        </svg>
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-latest`}
        title={latestSeqNo !== undefined ? `跳转到最新记录 (#${String(latestSeqNo).padStart(3, '0')})` : '跳转到最新记录'}
        disabled={!canJumpLatest}
        onClick={onJumpLatest}
        className="ce-pg-arrow"
      >
        <svg viewBox="0 0 20 20" fill="currentColor">
          <path d="M5.293 14.707a1 1 0 010-1.414L8.586 10 5.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0zM13 5a1 1 0 011 1v8a1 1 0 11-2 0V6a1 1 0 011-1z" />
        </svg>
      </button>
    </>
  );
}
