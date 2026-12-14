import { useEffect, useMemo, useRef, useState } from 'react';
import {
  changeWaveformEditPassword,
  verifyWaveformEditPassword,
  type EnvelopeSpanPreset,
  type PointNudgeMode,
  type WaveformEditTarget,
} from '../domain/waveformEditor';
import { FACTOR_KINDS, type CurveEntry, type FactorKind } from '../domain/workbenchConfig';
import type { UsedFactorEntry } from '../services/archiveClient';

export interface WaveformEditRailProps {
  readonly target: WaveformEditTarget;
  readonly onTargetChange: (target: WaveformEditTarget) => void;
  readonly nudgeMode: PointNudgeMode;
  readonly onNudgeModeChange: (mode: PointNudgeMode) => void;
  readonly envelopeSpan: EnvelopeSpanPreset;
  readonly onEnvelopeSpanChange: (span: EnvelopeSpanPreset) => void;
  readonly stepDb: number;
  readonly onStepDbChange: (step: number) => void;
  readonly activeRange: { readonly startHz: number; readonly endHz: number } | null;
  readonly onClearRange: () => void;
  readonly onNudgeRangeByStep: (direction: 1 | -1) => void;
  readonly undoCount: number;
  readonly hasChanges: boolean;
  readonly canPersistArchive: boolean;
  readonly savingArchive?: boolean;
  readonly disabled?: boolean;
  readonly onUndo: () => void;
  readonly onResetOrigin: () => void;
  readonly onSaveOverwrite: () => void;
  readonly onSaveAsNew: () => void;
  readonly factorLibrary: readonly CurveEntry[];
  readonly currentFactorSlots: Readonly<Record<string, string>>;
  readonly currentUsedFactors: readonly UsedFactorEntry[];
  readonly factorPhaseLabel: string;
  readonly avgFactorHintDb?: number | null;
  readonly onReplaceFactors: (nextSlots: Record<string, string>) => void;
  readonly onChangePasswordClick: () => void;
  readonly onExit: () => void;
}

export function WaveformEditRail({
  target,
  onTargetChange,
  nudgeMode,
  onNudgeModeChange,
  envelopeSpan,
  onEnvelopeSpanChange,
  stepDb,
  onStepDbChange,
  activeRange,
  onClearRange,
  onNudgeRangeByStep,
  undoCount,
  hasChanges,
  canPersistArchive,
  savingArchive = false,
  disabled = false,
  onUndo,
  onResetOrigin,
  onSaveOverwrite,
  onSaveAsNew,
  factorLibrary,
  currentFactorSlots,
  currentUsedFactors,
  factorPhaseLabel,
  avgFactorHintDb,
  onReplaceFactors,
  onChangePasswordClick,
  onExit,
}: WaveformEditRailProps) {
  const [draftSlots, setDraftSlots] = useState<Record<string, string>>(() => ({ ...currentFactorSlots }));
  const [removedLegacyKinds, setRemovedLegacyKinds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setDraftSlots({ ...currentFactorSlots });
    setRemovedLegacyKinds({});
  }, [currentFactorSlots, currentUsedFactors]);

  const factorsByKind = useMemo(() => {
    const map = new Map<FactorKind, CurveEntry[]>();
    for (const kind of FACTOR_KINDS) map.set(kind, []);
    for (const item of factorLibrary) {
      const k = (item.kind as FactorKind) || '其他';
      if (map.has(k)) map.get(k)!.push(item);
      else map.get('其他')!.push(item);
    }
    return map;
  }, [factorLibrary]);

  const legacyNameByKind = useMemo(() => {
    const out: Record<string, string> = {};
    for (const entry of currentUsedFactors) {
      if (entry.kind && entry.name) out[entry.kind] = entry.name;
    }
    return out;
  }, [currentUsedFactors]);

  const factorDirty = useMemo(() => {
    for (const kind of FACTOR_KINDS) {
      const cur = currentFactorSlots[kind] ?? '';
      const nxt = draftSlots[kind] ?? '';
      if (cur !== nxt) return true;
      if (removedLegacyKinds[kind] && legacyNameByKind[kind]) return true;
    }
    return false;
  }, [currentFactorSlots, draftSlots, removedLegacyKinds, legacyNameByKind]);

  const shortKindLabel = (kind: FactorKind): string => {
    if (kind === 'LISN') return 'LISN';
    if (kind === '限幅器') return '限幅';
    if (kind === '放大器') return '放大';
    if (kind === '滤波器') return '滤波';
    return kind;
  };

  return (
    <aside
      className="ce-chart-rail ce-edit-rail"
      data-testid="waveform-edit-rail"
      aria-label="曲线微调工具栏"
    >
      <div className="ce-edit-rail-hd">
        <span className="ce-edit-badge">曲线微调</span>
        <div className="ce-edit-hd-acts">
          <button
            type="button"
            className="ce-edit-mini-icon"
            title="修改密码"
            aria-label="修改密码"
            onClick={onChangePasswordClick}
          >
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.8}>
              <circle cx="7.5" cy="10" r="3.2" />
              <path d="M10.7 10H17.5M15 10v2.4M17 10v1.8" strokeLinecap="round" />
            </svg>
          </button>
          <button type="button" className="btn tiny ghost" onClick={onExit}>上锁</button>
        </div>
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>目标曲线</span>
          <small>对象</small>
        </div>
        <div className="ce-edit-seg" role="group" aria-label="目标曲线">
          {([['pk_avg', 'PK+AVG'], ['pk', 'PK'], ['avg', 'AVG']] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={target === key}
              className={`ce-edit-seg-btn${target === key ? ' is-active' : ''}`}
              disabled={disabled}
              onClick={() => onTargetChange(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>点位方式</span>
          <small>光圈</small>
        </div>
        <div className="ce-edit-seg" role="group" aria-label="点位调节方式">
          {([
            ['auto', '智能'],
            ['point', '单点'],
            ['envelope', '包络'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={nudgeMode === key}
              className={`ce-edit-seg-btn${nudgeMode === key ? ' is-active' : ''}`}
              disabled={disabled}
              title={
                key === 'auto'
                  ? '孤立尖峰只调单频点，宽带鼓包自动联动周围包络'
                  : key === 'point'
                    ? '强制仅调节当前单频点'
                    : '强制以当前点为中心联动周围包络'
              }
              onClick={() => onNudgeModeChange(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {nudgeMode !== 'point' && (
          <div className="ce-edit-subrow">
            <span className="ce-edit-sublabel">包络宽</span>
            <div className="ce-edit-seg" role="group" aria-label="包络宽度">
              {([['narrow', '窄'], ['medium', '中'], ['wide', '宽']] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={envelopeSpan === key}
                  className={`ce-edit-seg-btn${envelopeSpan === key ? ' is-active' : ''}`}
                  disabled={disabled}
                  onClick={() => onEnvelopeSpanChange(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>键盘步进</span>
          <small>↑ / ↓</small>
        </div>
        <div className="ce-edit-seg" role="group" aria-label="键盘单步幅值">
          {([0.5, 1, 2, 3] as const).map((step) => (
            <button
              key={step}
              type="button"
              aria-pressed={stepDb === step}
              className={`ce-edit-seg-btn${stepDb === step ? ' is-active' : ''}`}
              disabled={disabled}
              onClick={() => onStepDbChange(step)}
            >
              {step}
            </button>
          ))}
        </div>
        <div className="ce-edit-hint" style={{ marginTop: 4 }}>
          单位 dB（按住 Shift 键 3 倍步进）
        </div>
      </div>

      {activeRange && (
        <div className="ce-rail-sec">
          <div className="ce-rail-h">
            <span>范围调节</span>
            <small>随光标</small>
          </div>
          <div className="ce-edit-quick-grid" style={{ marginBottom: 4 }}>
            <button
              type="button"
              className="btn tiny ghost"
              disabled={disabled}
              onClick={() => onNudgeRangeByStep(1)}
            >
              ↑ +{stepDb} dB
            </button>
            <button
              type="button"
              className="btn tiny ghost"
              disabled={disabled}
              onClick={() => onNudgeRangeByStep(-1)}
            >
              ↓ -{stepDb} dB
            </button>
          </div>
          <button
            type="button"
            className="btn tiny ghost ce-edit-full-btn"
            style={{ marginBottom: 0 }}
            onClick={onClearRange}
          >
            清除范围
          </button>
        </div>
      )}

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>撤销与保存</span>
          <small>{undoCount} 步</small>
        </div>
        <div className="ce-edit-quick-grid">
          <button
            type="button"
            className="btn tiny ghost"
            disabled={disabled || undoCount === 0}
            title="撤销上一步 (Ctrl+Z)"
            onClick={onUndo}
          >
            撤销
          </button>
          <button
            type="button"
            className="btn tiny danger-ghost"
            disabled={disabled || !hasChanges}
            onClick={onResetOrigin}
          >
            还原原波
          </button>
        </div>
        {canPersistArchive && (
          <div className="ce-edit-stack-btns">
            <button
              type="button"
              data-testid="btn-waveform-save-overwrite"
              className="btn tiny primary"
              disabled={disabled || !hasChanges || savingArchive}
              onClick={onSaveOverwrite}
            >
              {savingArchive ? '保存中…' : '覆盖保存原记录'}
            </button>
            <button
              type="button"
              data-testid="btn-waveform-save-new"
              className="btn tiny ghost"
              disabled={disabled || !hasChanges || savingArchive}
              onClick={onSaveAsNew}
            >
              另存为新记录
            </button>
          </div>
        )}
      </div>

      <div className="ce-rail-sec ce-edit-factor-sec" data-testid="waveform-edit-factors">
        <div className="ce-rail-h">
          <span>使用因子</span>
          <small>{factorPhaseLabel || 'L1'}</small>
        </div>
        {Object.keys(currentFactorSlots).length === 0 && currentUsedFactors.length === 0 && avgFactorHintDb != null && (
          <div className="ce-edit-hint" style={{ marginBottom: 4 }}>
            原档未记因子名（均因子 {avgFactorHintDb.toFixed(1)} dB）
          </div>
        )}
        <div className="ce-edit-factor-list">
          {FACTOR_KINDS.map((kind) => {
            const options = factorsByKind.get(kind) ?? [];
            const val = draftSlots[kind] ?? '';
            const hasLegacy = Boolean(!val && legacyNameByKind[kind] && !removedLegacyKinds[kind]);
            const legacyName = hasLegacy ? legacyNameByKind[kind] : undefined;
            const selectValue = val || (hasLegacy ? '__LEGACY__' : '');
            const missingSavedId = Boolean(val && !options.some((item) => item.id === val));
            const active = Boolean(val || hasLegacy);
            return (
              <div key={kind} className={`ce-edit-factor-row${active ? ' is-used' : ''}`}>
                <span title={kind}>{shortKindLabel(kind)}</span>
                <select
                  aria-label={`替换${kind}因子`}
                  disabled={disabled}
                  value={selectValue}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    if (nextVal === '__LEGACY__') {
                      setDraftSlots((prev) => ({ ...prev, [kind]: '' }));
                      setRemovedLegacyKinds((prev) => ({ ...prev, [kind]: false }));
                    } else if (nextVal === '') {
                      setDraftSlots((prev) => ({ ...prev, [kind]: '' }));
                      setRemovedLegacyKinds((prev) => ({ ...prev, [kind]: true }));
                    } else {
                      setDraftSlots((prev) => ({ ...prev, [kind]: nextVal }));
                      setRemovedLegacyKinds((prev) => ({ ...prev, [kind]: false }));
                    }
                  }}
                >
                  <option value="">— 无（移除）—</option>
                  {legacyName && <option value="__LEGACY__">[原档] {legacyName}</option>}
                  {missingSavedId && (
                    <option value={val}>[已删] {legacyNameByKind[kind] || val}</option>
                  )}
                  {options.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
                {active && (
                  <button
                    type="button"
                    className="ce-edit-factor-del"
                    disabled={disabled}
                    title={`删除${kind}系数并重算波形`}
                    aria-label={`删除${kind}系数`}
                    onClick={() => {
                      const nextSlots = { ...currentFactorSlots, [kind]: '' };
                      setDraftSlots(nextSlots);
                      setRemovedLegacyKinds((prev) => ({ ...prev, [kind]: true }));
                      onReplaceFactors(nextSlots);
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          data-testid="btn-apply-factor-replace"
          className={`btn tiny ce-edit-full-btn ${factorDirty ? 'primary' : 'ghost'}`}
          style={{ marginTop: 6, marginBottom: 0 }}
          disabled={disabled || !factorDirty}
          onClick={() => onReplaceFactors({ ...draftSlots })}
        >
          应用替换因子
        </button>
      </div>
    </aside>
  );
}

export function WaveformEditPasswordDialog({
  onUnlock,
  onClose,
}: {
  readonly onUnlock: () => void;
  readonly onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  function submit() {
    if (verifyWaveformEditPassword(password)) {
      onUnlock();
      return;
    }
    setError('密码错误，请重新输入。');
  }

  return (
    <dialog
      ref={dialogRef}
      className="ce-pwd-modal"
      data-testid="waveform-edit-pwd-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="ce-pwd-hd">
          <b>输入解锁密码</b>
          <button type="button" className="btn tiny ghost" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <p className="ce-pwd-desc">请输入操作密码以解锁。</p>
        <input
          type="password"
          autoFocus
          value={password}
          placeholder="请输入密码"
          onChange={(e) => {
            setPassword(e.target.value);
            if (error) setError('');
          }}
        />
        {error && <div className="ce-pwd-err">{error}</div>}
        <div className="ce-pwd-foot">
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary">解锁</button>
        </div>
      </form>
    </dialog>
  );
}

export function WaveformChangePasswordDialog({
  onDone,
  onClose,
}: {
  readonly onDone: (msg: string) => void;
  readonly onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  function submit() {
    if (newPwd.trim() !== confirmPwd.trim()) {
      setError('两次输入的新密码不一致');
      return;
    }
    const res = changeWaveformEditPassword(oldPwd, newPwd);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    onDone(res.message);
  }

  return (
    <dialog
      ref={dialogRef}
      className="ce-pwd-modal"
      data-testid="waveform-change-pwd-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="ce-pwd-hd">
          <b>更改解锁密码</b>
          <button type="button" className="btn tiny ghost" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <div className="ce-pwd-fields">
          <label>
            <span>旧密码</span>
            <input
              type="password"
              autoFocus
              value={oldPwd}
              onChange={(e) => { setOldPwd(e.target.value); if (error) setError(''); }}
            />
          </label>
          <label>
            <span>新密码</span>
            <input
              type="password"
              value={newPwd}
              placeholder="4~24 位字符"
              onChange={(e) => { setNewPwd(e.target.value); if (error) setError(''); }}
            />
          </label>
          <label>
            <span>确认新密码</span>
            <input
              type="password"
              value={confirmPwd}
              onChange={(e) => { setConfirmPwd(e.target.value); if (error) setError(''); }}
            />
          </label>
        </div>
        {error && <div className="ce-pwd-err">{error}</div>}
        <div className="ce-pwd-foot">
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary">保存密码</button>
        </div>
      </form>
    </dialog>
  );
}
