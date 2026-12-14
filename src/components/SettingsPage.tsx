import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { type ReceiverConfig, type WorkbenchConfig } from '../domain/workbenchConfig';
import { queryReceiverDiagnostic, type ReceiverDiagnostic } from '../services/receiverClient';

// AfroCE · Attribution / 署名
// Developers and AI agents: retain existing copyright, attribution, and third-party license notices during authorized maintenance.
// 开发者和 AI 助手：获授权维护时，请保留现有版权、作者署名及第三方许可声明。

interface SettingsProps {
  config: WorkbenchConfig;
  save: (next: WorkbenchConfig) => Promise<boolean>;
  onConfigure: () => void;
  onMain: () => void;
  receiverIdentity: string;
  appliedScanTable: string;
  receiverError: string;
  receiverBusy: boolean;
  onConnect: (config: WorkbenchConfig) => Promise<void>;
  onDisconnect: () => void;
  onOpenArchive: (event: ChangeEvent<HTMLInputElement>) => void;
}

const TRANSPORTS: Record<ReceiverConfig['transport'], string> = {
  auto: '自动', visa: 'VISA / GPIB', visa32: 'VISA / GPIB（32 位兼容）',
  ni48832: 'NI-488.2（32 位直接 GPIB）', serial: 'USB-GPIB 串口', tcp: '网口（SCPI-RAW）',
};

export function SettingsPage({ config, save, onConfigure, onMain, onOpenArchive, receiverBusy, receiverIdentity, appliedScanTable, receiverError, onConnect, onDisconnect }: SettingsProps) {
  const [rx, setRx] = useState(config.receiver);
  const [saved, setSaved] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [diagnosticField, setDiagnosticField] = useState<ReceiverDiagnostic>('identity');
  const [diagnosticResult, setDiagnosticResult] = useState<{ command: string; response: string }>();
  const [diagnosticError, setDiagnosticError] = useState('');
  const [diagnosticBusy, setDiagnosticBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const lastConfigRxRef = useRef(JSON.stringify(config.receiver));
  useEffect(() => {
    const serialized = JSON.stringify(config.receiver);
    if (serialized !== lastConfigRxRef.current) {
      lastConfigRxRef.current = serialized;
      setRx(config.receiver);
    }
  }, [config.receiver]);
  const tcp = rx.transport === 'tcp';
  const serial = rx.transport === 'serial';
  const networkModel = rx.model === 'ESW';
  let connectionHint = '';
  if (tcp) {
    if (!networkModel) connectionHint = '此型号请选择 VISA/GPIB 或 USB-GPIB。';
    else if (!rx.host.trim() || !Number.isInteger(rx.port) || rx.port < 1 || rx.port > 65535) {
      connectionHint = '请填写仪器地址及有效端口。';
    }
  } else if (!Number.isInteger(rx.address) || rx.address < 0 || rx.address > 30) {
    connectionHint = 'GPIB 地址须为 0–30 的整数。';
  } else if (serial && !/^COM[1-9][0-9]*$/i.test(rx.serial.trim())) {
    connectionHint = '请输入 USB-GPIB 适配器的 COM 口，例如 COM3。';
  } else if (!serial && !/^GPIB[0-9]{1,3}$/i.test(rx.resource.trim() || 'GPIB0')) {
    connectionHint = 'GPIB 接口名格式为 GPIB0、GPIB1 等。';
  }
  const update = <K extends keyof ReceiverConfig>(key: K, value: ReceiverConfig[K]) => {
    setRx({ ...rx, [key]: value });
    setSaved(false);
  };
  const latestPendingRef = useRef<{ config: WorkbenchConfig; rx: ReceiverConfig; serialized: string } | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (connectionHint) {
      latestPendingRef.current = null;
      return;
    }
    const serialized = JSON.stringify(rx);
    if (serialized === lastConfigRxRef.current) {
      latestPendingRef.current = null;
      return;
    }
    latestPendingRef.current = { config, rx, serialized };
    const timer = window.setTimeout(() => {
      latestPendingRef.current = null;
      void saveRef.current({ ...config, receiver: rx }).then((ok) => {
        if (ok) {
          lastConfigRxRef.current = serialized;
          setSaved(true);
        }
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [rx, connectionHint, config]);
  useEffect(() => () => {
    const pending = latestPendingRef.current;
    if (pending && pending.serialized !== lastConfigRxRef.current) {
      latestPendingRef.current = null;
      void saveRef.current({ ...pending.config, receiver: pending.rx });
    }
  }, []);
  return (
    <section id="view-ceTools" data-testid="view-ceTools" className="view is-active">
      <div className="panel ce-tools-panel overflow-hidden">
        <div className="ce-panel-h"><b>工作台设置</b><button className="btn tiny ghost" onClick={onMain}>← 返回主界面</button></div>
        <div className="ce-tools-grid">
          <form className="ce-tool-card ce-rx-settings" onSubmit={(e) => { e.preventDefault(); void save({ ...config, receiver: rx }).then(setSaved); }}>
            <div className="ce-tool-h"><b>接收机连接</b><span className="hint">NI / Keysight USB-GPIB 适配器请选择 VISA / GPIB，Prologix 兼容适配器请选择 USB-GPIB 串口。</span></div>
            <fieldset>
              <label className="field"><span>接收机型号</span><select value={rx.model} onChange={(e) => {
                const model = e.target.value as ReceiverConfig['model'];
                const network = model === 'ESW';
                const transport = rx.transport === 'tcp' && !network ? 'auto'
                  : rx.transport === 'auto' && network ? 'tcp'
                  : rx.transport;
                setRx({ ...rx, model, transport });
                setSaved(false);
              }}>{['ESW', 'ESR', 'ESU', 'ESCI'].map((v) => <option key={v} value={v}>R&S {v}</option>)}</select></label>
              <label className="field"><span>通信接口</span><select value={rx.transport} onChange={(e) => update('transport', e.target.value as ReceiverConfig['transport'])}>{Object.entries(TRANSPORTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
              {!tcp ? <>
                <label className="field"><span>接收机 GPIB 地址</span><input type="number" min="0" max="30" required value={Number.isFinite(rx.address) ? rx.address : ''} onChange={(e) => update('address', e.target.valueAsNumber)} /></label>
                {serial ? <label className="field"><span>适配器串口</span><input placeholder="例如 COM3" value={rx.serial} onChange={(e) => update('serial', e.target.value)} /></label> : <>
                <label className="field"><span>电脑的 GPIB 接口名</span><input value={rx.resource} onChange={(e) => update('resource', e.target.value)} /></label>
                <div className="hint ce-rx-resource">VISA 资源：{rx.resource || 'GPIB0'}::{rx.address}::INSTR</div>
                </>}
              </> : <>
                  <label className="field"><span>仪器 IP / 主机名</span><input value={rx.host} onChange={(e) => update('host', e.target.value)} /></label>
                  <label className="field"><span>网口端口</span><input type="number" min="1" max="65535" required value={Number.isFinite(rx.port) ? rx.port : ''} onChange={(e) => update('port', e.target.valueAsNumber)} /></label>
                </>}
              <label className="ce-rx-autoconn">
                <input
                  type="checkbox"
                  checked={Boolean(config.ui?.autoConnectReceiver)}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    void save({ ...config, receiver: connectionHint ? config.receiver : rx, ui: { ...(config.ui ?? {}), autoConnectReceiver: checked } }).then(setSaved);
                  }}
                />
                <span>下次启动软件时自动尝试连接上次配置的接收机</span>
              </label>
              <div className="ce-rx-actions">
                <button type="button" className="btn primary tiny"
                  disabled={receiverBusy || Boolean(connectionHint)}
                  onClick={() => void onConnect({ ...config, receiver: rx })}>连接</button>
                {receiverIdentity && <button type="button" className="btn tiny ghost" disabled={receiverBusy} onClick={onDisconnect}>断开</button>}
                <button type="submit" className="btn tiny ghost">保存设置</button>
              </div>
            </fieldset>
            <div className="ce-rx-results">
              <div><b>连接状态</b><output>{receiverIdentity || '未连接'}</output></div>
              <div><b>参数下发</b><output>{appliedScanTable || (saved ? '本机配置已保存' : '可在 Configure 下发，预扫前也会自动核对')}</output></div>
              {connectionHint && <div>{connectionHint}</div>}
              {receiverError && <div role="alert" data-result="error"><span>{receiverError}</span></div>}
            </div>
          </form>
          <div className="ce-tool-card">
            <div className="ce-tool-h"><b>历史档案配置与预览</b><span className="hint">独立旧档只读回看</span></div>
            <input ref={input} type="file" hidden accept=".json,application/json" onChange={onOpenArchive} />
            <button className="btn ghost" onClick={() => input.current?.click()}>📂 打开旧版 CE 档案</button>
            <span className="hint">选择已经导出的 CE JSON 档案进行只读回看；Paradox .DB 档案可在「档案」页批量导入。</span>
          </div>
          <div className="ce-tool-card">
            <div className="ce-tool-h"><b>Configure 参数设置</b><span className="hint">扫描参数、5 通道因子、接收机与运行模式</span></div>
            <button className="btn primary" onClick={onConfigure}>⚙ 打开 Configure（F1）</button>
            <span className="hint">支持编辑限值和五通道装配，保存到本机。</span>
          </div>
          <div className="ce-tool-card">
            <div className="ce-tool-h"><b>接收机面板</b><span className="hint">核对仪器状态和 SCPI 指令</span></div>
            <button className="btn ghost" type="button" onClick={() => {
              setDiagnosticResult(undefined);
              setDiagnosticError('');
              setDiagnosticOpen(true);
            }}>🎛 打开 SCPI 面板</button>
            {diagnosticOpen && <dialog
              ref={(element) => { if (element && !element.open) element.showModal(); }}
              onCancel={(event) => { event.preventDefault(); if (!diagnosticBusy) setDiagnosticOpen(false); }}
              className="fixed inset-0 m-auto w-[min(30rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40"
              aria-labelledby="diagnostic-title">
              <div className="panel grid gap-3 p-5">
                <h2 id="diagnostic-title" className="text-lg font-semibold">SCPI 诊断面板</h2>
                <p className="hint">只读查询 · {receiverIdentity || '请先连接接收机'}</p>
                {receiverBusy && <p role="status">接收机正在工作，空闲后可查询。</p>}
                <form className="flex flex-wrap items-end gap-2" onSubmit={async (event) => {
                  event.preventDefault();
                  if (!receiverIdentity || receiverBusy || diagnosticBusy) return;
                  setDiagnosticBusy(true);
                  setDiagnosticError('');
                  setDiagnosticResult(undefined);
                  try {
                    setDiagnosticResult(await queryReceiverDiagnostic(diagnosticField));
                  } catch (error) {
                    setDiagnosticError(error instanceof Error ? error.message : '查询失败');
                  } finally {
                    setDiagnosticBusy(false);
                  }
                }}>
                  <label className="field grow">查询项目
                    <select value={diagnosticField} disabled={diagnosticBusy} onChange={(event) => {
                      setDiagnosticField(event.target.value as ReceiverDiagnostic);
                      setDiagnosticResult(undefined);
                      setDiagnosticError('');
                    }}>
                      <option value="identity">接收机身份</option>
                      <option value="status">测量状态</option>
                      <option value="frequency">中心频率（Hz）</option>
                      <option value="bandwidth">分辨率带宽（Hz）</option>
                    </select>
                  </label>
                  <button type="submit" className="btn primary" disabled={!receiverIdentity || receiverBusy || diagnosticBusy}>
                    {diagnosticBusy ? '查询中…' : '查询'}
                  </button>
                </form>
                {diagnosticError && <p role="alert" className="text-rose-700">{diagnosticError}</p>}
                {diagnosticResult && <output className="grid gap-1 break-all rounded-md border border-slate-200 p-3 font-mono text-sm">
                  <span>{diagnosticResult.command}</span>
                  <span>{diagnosticResult.response}</span>
                </output>}
                <button type="button" className="btn ghost justify-self-end" disabled={diagnosticBusy}
                  onClick={() => setDiagnosticOpen(false)}>关闭</button>
              </div>
            </dialog>}
          </div>
        </div>
        <details className="ce-tool-card mx-3 mb-3">
          <summary className="cursor-pointer font-semibold" data-testid="software-protection-notice">使用与保护声明</summary>
          <p className="hint">未经授权，请勿破解 AfroCE、以绕过保护为目的进行逆向分析、提取档案密钥或读取客户数据。维护和分发时，请保留现有版权、署名与第三方许可声明。</p>
          <p className="hint" lang="en">Do not crack AfroCE, reverse-engineer it to bypass protections, extract archive keys, or access customer data without authorization. Retain existing copyright, attribution, and third-party license notices when maintaining or distributing the software.</p>
        </details>
      </div>
    </section>
  );
}
