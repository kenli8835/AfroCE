import { useEffect, useRef, useState } from 'react';
import {
  BUILT_IN_LIMITS,
  FACTOR_KINDS,
  phaseLabel,
  upsert,
  type ConfigureProfile,
  type ScanConfig,
  type WorkbenchConfig,
} from '../domain/workbenchConfig';
import {
  buildConfigureProfile,
  parseConfigureProfileJson,
  profileKindLabel,
  resolveConfigureProfile,
  sanitizeProfileFilename,
  serializeConfigureProfile,
  type ConfigureProfileKind,
} from '../domain/configureProfile';
import { hasSharedRfInputConflict, newScanTable, scanTableProblem, type ScanTable } from '../domain/scanTable';
import { pickConfigureProfileFile, saveConfigureProfileFile } from '../services/reportExport';
import { ConfigNumber, ConfigSelect, ScanTableEditor } from './ScanTableEditor';

const SPECTRUM_NUMBERS = [
  ['start', '起始频率 Start (MHz)', 0.15], ['stop', '终止频率 Stop (MHz)', 30],
  ['rbw', '中频带宽 RBW (kHz)', 9], ['vbw', '视频带宽 VBW (kHz)', 30],
  ['sweepTime', '扫描时间 Sweep (s)', 3], ['holdTime', '保持扫描 Hold (s)', 45],
] as const;

function LimitChoose({ label, value, options, onChange }: {
  label: string; value: string; options: typeof BUILT_IN_LIMITS; onChange: (value: string) => void;
}) {
  const id = label === '限值 A' ? 'configure-limit-a' : 'configure-limit-b';
  const labelFor = (entry: typeof options[number]) => `${entry.name} [${entry.id}]`;
  const entry = options.find((item) => item.id === value);
  const [query, setQuery] = useState(entry ? labelFor(entry) : value);
  useEffect(() => {
    setQuery(entry ? labelFor(entry) : value);
  }, [value, entry?.id, entry?.name]);
  const matches = options.filter((item) => labelFor(item).toLowerCase().includes(query.trim().toLowerCase()));
  return <ConfigSelect label={label}>
    <input list={id} value={query} placeholder="输入名称或 ID" onFocus={(e) => e.target.select()}
      onChange={(e) => {
        const text = e.target.value;
        setQuery(text);
        const selected = options.find((item) => labelFor(item) === text || item.id === text);
        if (selected) onChange(selected.id);
      }}
      onBlur={() => {
        const match = matches.length === 1 ? matches[0] : undefined;
        if (match) onChange(match.id);
        setQuery(match ? labelFor(match) : entry ? labelFor(entry) : value);
      }} />
    <datalist id={id}>{options.map((item) => <option key={item.id} value={labelFor(item)} />)}</datalist>
  </ConfigSelect>;
}

export function ConfigureDialog({ config, save, onClose, onFactors, applyScanTable, receiverUnavailable }: {
  config: WorkbenchConfig;
  save: (next: WorkbenchConfig) => Promise<boolean>;
  onClose: () => void;
  onFactors: () => void;
  currentLine?: string;
  applyScanTable?: (id: string) => Promise<string>;
  receiverUnavailable: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const importFileInput = useRef<HTMLInputElement>(null);
  const [scan, setScan] = useState(config.scan);
  const [slots, setSlots] = useState(config.slots);
  const [tables, setTables] = useState<readonly ScanTable[]>(() => config.scanTables ?? []);
  const [profiles, setProfiles] = useState<readonly ConfigureProfile[]>(() => config.configureProfiles ?? []);
  const [selectedProfileByKind, setSelectedProfileByKind] = useState<Record<ConfigureProfileKind, string>>(() => {
    const initialProfiles = config.configureProfiles ?? [];
    const speId = (config.ui?.activeSpeProfileId ?? '').trim();
    const recId = (config.ui?.activeRecProfileId ?? '').trim();
    return {
      spectrum: initialProfiles.some((item) => item.kind === 'spectrum' && item.id === speId) ? speId : '',
      receiver: initialProfiles.some((item) => item.kind === 'receiver' && item.id === recId) ? recId : '',
    };
  });
  const withActiveProfileUi = (nextSelected: Record<ConfigureProfileKind, string>) => ({
    ...(config.ui ?? {}),
    activeSpeProfileId: nextSelected.spectrum,
    activeRecProfileId: nextSelected.receiver,
  });
  const [savingProfileName, setSavingProfileName] = useState<string | null>(null);
  const [table, setTable] = useState(() => (config.scanTables ?? []).find((item) => item.id === scan.scanTableId) ?? (config.scanTables ?? [])[0] ?? newScanTable(''));
  const initialTableId = useRef(table.id);
  const [problem, setProblem] = useState('');
  const [applyNotice, setApplyNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const receiver = scan.scanKind !== 'spectrum';
  const sharedRfInput = false;
  const rfInputConflict = receiver && sharedRfInput && hasSharedRfInputConflict(table);
  const rfInputConflictMsg = '当前扫描表各启用段的 RF 端口不一致，请先在全局 RF 端口选择 Input 1 或 Input 2 统一各启用段后再保存或下发。';
  const activeKind: ConfigureProfileKind = receiver ? 'receiver' : 'spectrum';
  const kindProfiles = profiles.filter((item) => item.kind === activeKind);
  const selectedProfileId = selectedProfileByKind[activeKind];
  const selectedProfile = kindProfiles.find((item) => item.id === selectedProfileId);
  const limits = [...new Map([...BUILT_IN_LIMITS, ...config.limits].map((item) => [item.id, item])).values()];
  const originalTable = tables.find((item) => item.id === table.id);
  const dirtyTable = originalTable ? JSON.stringify(originalTable) !== JSON.stringify(table) : Boolean(table.name);
  const updateScan = (patch: Partial<ScanConfig>) => { setScan((previous) => ({ ...previous, ...patch })); setProblem(''); };
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function applyProfileEntry(profile: ConfigureProfile, options?: { persistToLibrary?: boolean; sourceLabel?: string }) {
    const resolved = resolveConfigureProfile({
      profile,
      config,
      currentScan: scan,
      currentTables: tables,
    });
    if (!resolved.ok) {
      setApplyNotice('');
      setProblem(resolved.message);
      return false;
    }
    if (profile.kind === 'receiver' && sharedRfInput && resolved.nextTable && hasSharedRfInputConflict(resolved.nextTable)) {
      setScan(resolved.nextScan);
      setSlots(resolved.nextSlots);
      setTable(resolved.nextTable);
      setApplyNotice('');
      setProblem('已加载该 REC 方案到编辑区，但存在 RF 端口冲突，暂未写入本机。请先在全局 RF 端口统一选择 Input 1 或 Input 2 后再保存或下发。');
      return false;
    }
    let nextProfiles = profiles;
    let targetProfileId = profile.id;
    if (options?.persistToLibrary) {
      const sameName = profiles.find((item) => item.kind === profile.kind && item.name.trim() === profile.name.trim());
      if (sameName) {
        targetProfileId = sameName.id;
        const updated: ConfigureProfile = { ...profile, id: sameName.id };
        nextProfiles = profiles.map((item) => (item.id === sameName.id ? updated : item));
      } else {
        nextProfiles = [...profiles, profile];
      }
    }
    const nextTables = resolved.nextTables ?? tables;
    const nextTable = resolved.nextTable ?? table;
    const nextSelected = { ...selectedProfileByKind, [profile.kind]: targetProfileId };
    setBusy(true);
    try {
      const ok = await save({
        ...config,
        scan: resolved.nextScan,
        slots: resolved.nextSlots,
        scanTables: nextTables,
        configureProfiles: nextProfiles,
        ui: withActiveProfileUi(nextSelected),
      });
      if (!ok) {
        setProblem('加载方案失败：无法写入本地配置。');
        return false;
      }
      setScan(resolved.nextScan);
      setSlots(resolved.nextSlots);
      setTables(nextTables);
      if (resolved.nextTable) {
        setTable(nextTable);
        initialTableId.current = nextTable.id;
      }
      setProfiles(nextProfiles);
      setSelectedProfileByKind(nextSelected);
      setProblem('');
      setApplyNotice(`${options?.sourceLabel ?? '已加载'}${profileKindLabel(profile.kind)}方案「${profile.name}」。`);
      return true;
    } finally {
      setBusy(false);
    }
  }

  function startSaveProfile() {
    const defaultName = selectedProfile?.name
      || (activeKind === 'receiver' && table.name ? `${table.name}_REC` : `${activeKind === 'spectrum' ? 'SPE' : 'REC'}方案`);
    setSavingProfileName(defaultName);
    setProblem('');
  }

  async function commitSaveProfile() {
    const trimmed = (savingProfileName ?? '').trim();
    if (!trimmed) {
      setProblem('请输入方案名称。');
      return;
    }
    if (activeKind === 'receiver') {
      const tableErr = scanTableProblem(table, { sharedRfInput });
      if (tableErr) {
        setProblem(`保存 REC 方案前请先修正扫描表：${tableErr}`);
        return;
      }
    }
    const existing = profiles.find((item) => item.kind === activeKind && item.name.trim() === trimmed);
    const built = buildConfigureProfile({
      id: existing?.id,
      name: trimmed,
      kind: activeKind,
      scan,
      slots,
      table,
      config,
    });
    const nextProfiles = existing
      ? profiles.map((item) => (item.id === existing.id ? built : item))
      : [...profiles, built];
    const nextSelected = { ...selectedProfileByKind, [activeKind]: built.id };
    setBusy(true);
    try {
      const ok = await save({
        ...config,
        configureProfiles: nextProfiles,
        ui: withActiveProfileUi(nextSelected),
      });
      if (!ok) {
        setProblem('保存方案失败，请重试。');
        return;
      }
      setProfiles(nextProfiles);
      setSelectedProfileByKind(nextSelected);
      setSavingProfileName(null);
      setProblem('');
      const subDir = activeKind === 'spectrum' ? 'configures/spe' : 'configures/rec';
      const relFile = `${subDir}/${sanitizeProfileFilename(built.name, activeKind)}`;
      setApplyNotice(`已${existing ? '更新' : '保存'}${profileKindLabel(activeKind)}方案「${built.name}」→ ${relFile}`);
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelectedProfile() {
    if (!selectedProfile || busy) return;
    if (!window.confirm(`确定删除${profileKindLabel(activeKind)}方案「${selectedProfile.name}」吗？`)) return;
    const nextProfiles = profiles.filter((item) => item.id !== selectedProfile.id);
    const nextSelected = { ...selectedProfileByKind, [activeKind]: '' };
    setBusy(true);
    try {
      const ok = await save({
        ...config,
        configureProfiles: nextProfiles,
        ui: withActiveProfileUi(nextSelected),
      });
      if (!ok) {
        setProblem('删除方案失败，请重试。');
        return;
      }
      setProfiles(nextProfiles);
      setSelectedProfileByKind(nextSelected);
      setProblem('');
      setApplyNotice(`已删除${profileKindLabel(activeKind)}方案「${selectedProfile.name}」。`);
    } finally {
      setBusy(false);
    }
  }

  async function exportCurrentProfile() {
    if (activeKind === 'receiver') {
      const tableErr = scanTableProblem(table, { sharedRfInput });
      if (tableErr) {
        setProblem(`导出 REC 方案前请先修正扫描表：${tableErr}`);
        return;
      }
    }
    const exportName = selectedProfile?.name
      || (activeKind === 'receiver' && table.name ? table.name : 'SPE_Configure');
    const built = buildConfigureProfile({
      id: selectedProfile?.id,
      name: exportName,
      kind: activeKind,
      scan,
      slots,
      table,
      config,
    });
    const json = serializeConfigureProfile(built);
    const filename = sanitizeProfileFilename(built.name, activeKind);
    setBusy(true);
    try {
      const result = await saveConfigureProfileFile(activeKind, filename, json);
      if (result.status === 'saved') {
        setProblem('');
        setApplyNotice(`已导出${profileKindLabel(activeKind)}配置文件：${result.path}`);
      } else if (result.status === 'cancelled') {
        setApplyNotice('已取消导出。');
      } else {
        setApplyNotice('');
        setProblem(result.message || '导出配置文件失败。');
      }
    } finally {
      setBusy(false);
    }
  }

  async function importProfileText(text: string) {
    const parsed = parseConfigureProfileJson(text, activeKind);
    if (!parsed.ok) {
      setApplyNotice('');
      setProblem(parsed.message);
      return;
    }
    await applyProfileEntry(parsed.profile, { persistToLibrary: true, sourceLabel: '已导入并加载' });
  }

  async function triggerImportProfile() {
    if (busy) return;
    const picked = await pickConfigureProfileFile(activeKind);
    if (picked.status === 'unsupported') {
      importFileInput.current?.click();
      return;
    }
    if (picked.status === 'cancelled') {
      return;
    }
    if (picked.status === 'error') {
      setApplyNotice('');
      setProblem(picked.message);
      return;
    }
    await importProfileText(picked.content);
  }

  async function handleImportProfileFile(file: File | undefined) {
    if (!file) return;
    try {
      await importProfileText(await file.text());
    } catch {
      setApplyNotice('');
      setProblem('读取配置文件失败，请检查文件是否损坏。');
    }
  }
  async function persistCurrentConfig(options?: { updateSelectedProfile?: boolean }): Promise<{
    ok: boolean;
    savedTableId: string;
    updatedProfileName?: string;
  }> {
    if (!SPECTRUM_NUMBERS.every(([key, , fallback]) => Number.isFinite(scan[key] ?? fallback) && (scan[key] ?? fallback) > 0) ||
      scan.stop <= scan.start || !Number.isFinite(scan.referenceLevel ?? 80) || !((scan.displayRange ?? 80) > 0) ||
      !((scan.warningDb ?? 6) >= 0)) {
      setProblem('请检查起止频率、带宽、时间和显示数值。');
      return { ok: false, savedTableId: '' };
    }
    let nextTables = tables;
    let savedTable = originalTable;
    if (receiver || dirtyTable) {
      const tableErr = scanTableProblem(table, { sharedRfInput });
      if (tableErr) {
        setProblem(`扫描表参数有误：${tableErr}`);
        return { ok: false, savedTableId: '' };
      }
      const normalizedTable: ScanTable = { ...table, name: table.name.trim(), legacy: false };
      nextTables = upsert(tables, normalizedTable);
      savedTable = normalizedTable;
    }
    const savedTableId = savedTable?.id ?? '';
    const nextScan: ScanConfig = { ...scan, scanTableId: savedTableId };

    let nextProfiles = profiles;
    let updatedProfileName: string | undefined;
    if (options?.updateSelectedProfile && selectedProfile) {
      const built = buildConfigureProfile({
        id: selectedProfile.id,
        name: selectedProfile.name,
        kind: activeKind,
        scan: nextScan,
        slots,
        table: savedTable ?? table,
        config,
      });
      nextProfiles = profiles.map((item) => (item.id === selectedProfile.id ? built : item));
      updatedProfileName = built.name;
    }

    setBusy(true);
    try {
      const ok = await save({
        ...config,
        scan: nextScan,
        scanTables: nextTables,
        configureProfiles: nextProfiles,
        slots,
        ui: withActiveProfileUi(selectedProfileByKind),
      });
      if (!ok) {
        setProblem('保存失败，请检查当前任务和配置。');
        return { ok: false, savedTableId: '' };
      }
      setTables(nextTables);
      if (savedTable) {
        setTable(savedTable);
        initialTableId.current = savedTable.id;
      }
      setScan(nextScan);
      setProfiles(nextProfiles);
      return { ok: true, savedTableId, updatedProfileName };
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickSave() {
    if (busy) return;
    setProblem('');
    const result = await persistCurrentConfig({ updateSelectedProfile: true });
    if (!result.ok) return;
    if (result.updatedProfileName) {
      const subDir = activeKind === 'spectrum' ? 'configures/spe' : 'configures/rec';
      const relFile = `${subDir}/${sanitizeProfileFilename(result.updatedProfileName, activeKind)}`;
      setApplyNotice(`已保存并更新${profileKindLabel(activeKind)}方案「${result.updatedProfileName}」→ ${relFile}`);
    } else {
      setApplyNotice('当前配置已保存到本机。');
    }
  }

  async function handleSetToReceiver() {
    if (busy) return;
    setProblem('');
    const result = await persistCurrentConfig({ updateSelectedProfile: Boolean(selectedProfile) });
    if (!result.ok) return;
    if (!receiver) {
      setApplyNotice('当前频谱仪配置已保存到本机（频谱仪模式实机下发待仪器联调接入，当前仅接收机扫描表支持直接 SET 下发）。');
      return;
    }
    if (!applyScanTable || receiverUnavailable) {
      setApplyNotice(`当前配置已保存到本机；${receiverUnavailable || '当前未连接接收机，请先连接后再下发。'}`);
      return;
    }
    if (!result.savedTableId) {
      setProblem('请先填写有效的扫描表后再下发到接收机。');
      return;
    }
    setBusy(true);
    setApplyNotice('正在下发扫描表到接收机并回读…');
    try {
      setApplyNotice(await applyScanTable(result.savedTableId));
    } catch (error) {
      setApplyNotice('');
      setProblem(error instanceof Error ? error.message : '接收机没有确认下发。');
    } finally {
      setBusy(false);
    }
  }

  async function openFactors() {
    const result = await persistCurrentConfig({ updateSelectedProfile: false });
    if (result.ok) {
      onFactors();
      onClose();
    }
  }

  const close = () => {
    const dirty = dirtyTable || JSON.stringify(scan) !== JSON.stringify(config.scan) ||
      JSON.stringify(slots) !== JSON.stringify(config.slots) || table.id !== initialTableId.current;
    if (!busy && (!dirty || window.confirm('有未保存的 Configure 修改，确定直接关闭？'))) onClose();
  };

  function slot(key: keyof WorkbenchConfig['slots'], label: string, options: WorkbenchConfig['factors']) {
    const current = slots[key];
    const shown = config.factors.filter((item) => item.id === current || options.some((option) => option.id === item.id));
    return <ConfigSelect key={key} label={label}><select value={current ?? ''} onChange={(e) => {
      const next = { ...slots };
      if (key === 'LISN') {
        for (const existingKey of Object.keys(next)) {
          if (existingKey.startsWith('LISN:')) {
            delete next[existingKey as keyof WorkbenchConfig['slots']];
          }
        }
      }
      if (e.target.value) next[key] = e.target.value;
      else delete next[key];
      setSlots(next);
    }}><option value="">未装配 · 0 dB</option>
      {shown.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></ConfigSelect>;
  }
  const lisn = config.factors.filter((item) => item.kind === 'LISN');
  const selectedLisn = config.factors.find((item) => item.id === slots.LISN);
  const selectedLisnPhases = selectedLisn?.linePoints
    ? Object.keys(selectedLisn.linePoints).map((key) => phaseLabel(key))
    : [];

  return <dialog ref={dialog} onCancel={(e) => { e.preventDefault(); close(); }} className="ce-config-modal afro-config-modal">
    <form noValidate onSubmit={(e) => { e.preventDefault(); if (!busy && !rfInputConflict) void handleQuickSave(); }}>
      <header className="afro-config-head">
        <div><b>Configure 参数设置中心</b></div>
        <p>扫描方式、限值与波形显示、六通道因子链路和检波选项。</p>
        <div role="tablist" aria-label="扫描方式" className="afro-config-tabs">
          {([['spectrum', '频谱仪扫描 (Spectrum)'], ['receiver', '接收机扫描 (Receiver Scan)']] as const).map(([key, label]) =>
            <button key={key} role="tab" type="button" aria-selected={(receiver ? 'receiver' : 'spectrum') === key}
              className={`btn tiny ${(receiver ? 'receiver' : 'spectrum') === key ? 'primary' : 'ghost'}`}
              disabled={busy} onClick={() => { setSavingProfileName(null); updateScan({ scanKind: key }); }}>{label}</button>)}
        </div>
        <div className={`afro-profile-bar ${activeKind === 'spectrum' ? 'is-spe' : 'is-rec'}`} data-testid="configure-profile-bar">
          <span className={`afro-profile-badge ${activeKind === 'spectrum' ? 'is-spe' : 'is-rec'}`}>
            {activeKind === 'spectrum' ? 'SPE 方案' : 'REC 方案'}
          </span>
          <select
            aria-label={activeKind === 'spectrum' ? '选择 SPE 方案' : '选择 REC 方案'}
            value={selectedProfileId}
            disabled={busy}
            onChange={(e) => {
              const id = e.target.value;
              if (!id) {
                setSelectedProfileByKind((prev) => ({ ...prev, [activeKind]: '' }));
                return;
              }
              const target = kindProfiles.find((item) => item.id === id);
              if (target) void applyProfileEntry(target);
            }}
          >
            <option value="">{kindProfiles.length ? `选择已存 ${activeKind === 'spectrum' ? 'SPE' : 'REC'} 方案 (${kindProfiles.length})` : `暂无已存 ${activeKind === 'spectrum' ? 'SPE' : 'REC'} 方案`}</option>
            {kindProfiles.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
          <button
            type="button"
            className="btn tiny primary"
            disabled={busy || rfInputConflict}
            title={rfInputConflict ? rfInputConflictMsg : (selectedProfile ? `保存当前参数并更新方案「${selectedProfile.name}」` : '保存当前 Configure 参数到本机')}
            onClick={() => void handleQuickSave()}
          >
            保存
          </button>
          {savingProfileName !== null ? (
            <div className="afro-profile-save-inline">
              <input
                type="text"
                value={savingProfileName}
                placeholder="输入方案名称"
                aria-label="方案名称"
                autoFocus
                onChange={(e) => setSavingProfileName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitSaveProfile();
                  } else if (e.key === 'Escape') {
                    setSavingProfileName(null);
                  }
                }}
              />
              <button type="button" className="btn tiny primary" disabled={busy} onClick={() => void commitSaveProfile()}>确定</button>
              <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => setSavingProfileName(null)}>取消</button>
            </div>
          ) : (
            <button type="button" className="btn tiny ghost" disabled={busy} onClick={startSaveProfile}>另存为方案</button>
          )}
          <button type="button" className="btn tiny ghost" disabled={busy || !selectedProfile} onClick={() => void deleteSelectedProfile()}>删除</button>
          <span className="afro-profile-sep" aria-hidden="true" />
          <button
            type="button"
            className="btn tiny ghost"
            disabled={busy}
            title={`另存为独立 ${activeKind === 'spectrum' ? '.spe.afroce.json' : '.rec.afroce.json'} 文件（只记录限值与因子名称）`}
            onClick={() => void exportCurrentProfile()}
          >
            导出 {activeKind === 'spectrum' ? 'SPE' : 'REC'} 文件
          </button>
          <button
            type="button"
            className="btn tiny ghost"
            disabled={busy}
            title={`导入 ${activeKind === 'spectrum' ? '.spe.afroce.json' : '.rec.afroce.json'} 方案文件（默认定位到 configures/${activeKind === 'spectrum' ? 'spe' : 'rec'}）`}
            onClick={() => void triggerImportProfile()}
          >
            导入 {activeKind === 'spectrum' ? 'SPE' : 'REC'} 文件
          </button>
          <input
            ref={importFileInput}
            type="file"
            accept=".json,.afroce.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              void handleImportProfileFile(file);
            }}
          />
        </div>
        {problem && (
          <div className="afro-profile-alert" role="alert">
            <span>{problem}</span>
            <button type="button" className="btn tiny ghost" onClick={() => setProblem('')}>知道了</button>
          </div>
        )}
      </header>
      <div className="afro-config-body">
        <div role="tabpanel" hidden={!receiver}>
          <ScanTableEditor tables={tables} table={table} sharedRfInput={false}
            setTable={(next) => { setTable(next); setApplyNotice(''); setProblem(''); }} busy={busy} />
        </div>
        {!receiver && <section role="tabpanel" className="ce-cfg-sec" data-testid="configure-spectrum">
          <div className="ce-cfg-sec-h"><b>频谱仪扫描参数（RBW / VBW / Sweep）</b>
            <div className="afro-config-actions">
              {([[0.009, 30], [0.15, 30], [30, 300], [30, 1000]] as const).map(([start, stop]) =>
                <button type="button" key={start + stop} className="btn tiny ghost" onClick={() => updateScan({ start, stop })}>{start}–{stop}M</button>)}
            </div>
          </div>
          <div className="ce-cfg-grid-4">
            {SPECTRUM_NUMBERS.map(([key, label, fallback]) =>
              <ConfigNumber key={key} label={label} value={scan[key] ?? fallback} onChange={(v) => updateScan({ [key]: v })} />)}
            <ConfigSelect label="衰减器 ATT (dB)">
              <select
                value={/^auto$/i.test(scan.attenuation || '') ? 'Auto' : (scan.attenuation || 'Auto')}
                onChange={(e) => updateScan({ attenuation: e.target.value })}
              >
                {[...new Set([
                  'Auto', '0', '10', '20', '30', '40',
                  ...(/^auto$/i.test(scan.attenuation || '') || !scan.attenuation ? [] : [scan.attenuation]),
                ])].map((value) => (
                  <option key={value} value={value}>{value === 'Auto' ? 'Auto' : `${value} dB`}</option>
                ))}
              </select>
            </ConfigSelect>
            <ConfigSelect label="扫描曲线 Trace A/B"><select value={scan.detectors ?? 'PK + AVG'}
              onChange={(e) => updateScan({ detectors: e.target.value as NonNullable<ScanConfig['detectors']> })}>
              {['PK + AVG', 'PK + QP + AVG', 'PK', 'QP', 'AVG'].map((item) => <option key={item}>{item}</option>)}</select></ConfigSelect>
          </div>
        </section>}
        <section className="ce-cfg-sec">
          <div className="ce-cfg-sec-h"><b>测量模式、限值与波形显示设置</b>
            <ConfigSelect label="测量模式"><select data-testid="measurement-mode-group" value={scan.measurementMode ?? 'Conduction'}
              onChange={(e) => updateScan({ measurementMode: e.target.value as NonNullable<ScanConfig['measurementMode']> })}>
              {['Clamp', 'Loop', 'ISN', 'Conduction'].map((item) => <option key={item}>{item}</option>)}</select></ConfigSelect>
          </div>
          <div className="ce-cfg-grid-4">
            <ConfigNumber label="参考电平 Ref Level (dBµV)" value={scan.referenceLevel ?? 80} onChange={(v) => updateScan({ referenceLevel: v })} />
            <ConfigSelect label="显示跨度 RANGE (dB)"><select value={scan.displayRange ?? 80} onChange={(e) => updateScan({ displayRange: Number(e.target.value) })}>
              {[80, 100, 120].map((value) => <option key={value} value={value}>{value} dB</option>)}</select></ConfigSelect>
            <div className="field"><span>读数与限值单位</span><div className="hint">读数和限值用 dBµV，修正量与裕量用 dB。</div></div>
            <ConfigNumber label="裕量警告偏移 (dB)" value={scan.warningDb ?? 6} min={0} onChange={(v) => updateScan({ warningDb: v })} />
            <LimitChoose label="限值 A" value={scan.limitA} options={limits} onChange={(v) => updateScan({ limitA: v })} />
            <LimitChoose label="限值 B" value={scan.limitB} options={limits} onChange={(v) => updateScan({ limitB: v })} />
            <ConfigSelect label="频率轴"><select aria-label="频率轴" value={scan.scale ?? 'LOG'}
              onChange={(e) => updateScan({ scale: e.target.value as 'LOG' | 'LIN' })}><option>LOG</option><option>LIN</option></select></ConfigSelect>
            <div className="afro-scan-toggles">
              <label><input type="checkbox" checked={scan.hideLimitNames ?? false} onChange={(e) => updateScan({ hideLimitNames: e.target.checked })} />隐藏限值名</label>
              <label><input type="checkbox" checked={scan.hideLimits ?? false} onChange={(e) => updateScan({ hideLimits: e.target.checked })} />No Limit（不画限值）</label>
            </div>
          </div>
        </section>
        <section className="ce-cfg-sec">
          <div className="ce-cfg-sec-h"><b title="预扫保留原始迹线，Mark 和余量按因子计算修正值">6 通道因子链路（LISN + 线缆 + 限幅器 − 放大器 + 滤波器 + 其他）</b>
            <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => void openFactors()}>管理因子库 / Excel 导入</button></div>
          <div className="ce-cfg-grid-3">
            {slot('LISN', 'LISN / 天线 (+)', lisn)}
            {FACTOR_KINDS.slice(1).map((kind) => slot(
              kind,
              kind === '放大器' ? `${kind} (−)` : kind === '其他' ? '其他（衰减器等）(+)' : `${kind} (+)`,
              config.factors.filter((item) => item.kind === kind),
            ))}
          </div>
          {selectedLisn && (
            <div className="hint" style={{ marginTop: 4 }}>
              {selectedLisnPhases.length > 0
                ? `当前 LISN「${selectedLisn.name}」已含 ${selectedLisnPhases.join(' / ')} 系数，测试切换相线时自动匹配。`
                : `当前 LISN「${selectedLisn.name}」将按其配置相线自动参与修正。`}
            </div>
          )}
        </section>
      </div>
      <footer className="afro-config-foot"><span className={problem || rfInputConflict ? 'text-red-700' : 'hint'} role="status">
        {problem || (rfInputConflict ? rfInputConflictMsg : '') || applyNotice || (receiverUnavailable ? receiverUnavailable : '点击「保存」保存到本机；点击「SET 到接收机」保存并下发扫描表。')}</span>
        <div className="afro-config-actions">
          <button
            type="button"
            className="btn primary"
            data-testid="apply-receiver-scan-table"
            disabled={busy || rfInputConflict || (receiver && Boolean(receiverUnavailable))}
            title={rfInputConflict ? rfInputConflictMsg : (receiver && receiverUnavailable ? receiverUnavailable : '保存当前配置并下发扫描表到接收机')}
            onClick={() => void handleSetToReceiver()}
          >
            SET 到接收机
          </button>
          <button className="btn ghost" type="button" disabled={busy} onClick={close}>关闭</button>
        </div>
      </footer>
    </form>
  </dialog>;
}
