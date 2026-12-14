import { pointResult } from '../domain/recordVerdict';
import { formatDb } from '../domain/format';
import type { MarkerRecord } from '../domain/types';
import type { FinalDetectorMode, FinalPointResultDto } from '../services/finalClient';

export interface EutDisplayInfo {
  readonly customer: string;
  readonly product: string;
  readonly model: string;
  readonly formatName: string;
  readonly voltage: string;
  readonly line: string;
  readonly operator: string;
  readonly site: string;
  readonly temp: string;
  readonly humidity: string;
  readonly airPress: string;
  readonly note: string;
}

const eutRows: readonly (readonly (readonly [keyof EutDisplayInfo, string, string, number?])[])[] = [
  [
    ['site', '场地', 'EMC 1#'],
    ['temp', '温度', '23.5'],
    ['humidity', '湿度', '52'],
    ['airPress', '气压', '1013'],
    ['operator', '测试员', 'Bill'],
  ],
  [
    ['line', '相线', 'L1'],
    ['voltage', '电源', 'AC230V/50Hz'],
    ['formatName', '测试模式', '测试模式'],
    ['customer', '案件编号', '案件编号 / 客户名称', 60],
  ],
  [
    ['product', '产品名称', '产品名称'],
    ['model', '型号', 'M/N'],
  ],
];

const ENV_UNITS: Partial<Record<keyof EutDisplayInfo, string>> = {
  temp: '°C',
  humidity: '%RH',
  airPress: 'mbar',
};

function stripEnvUnit(field: keyof EutDisplayInfo, value: string): string {
  if (!value) return '';
  if (field === 'temp') return value.replace(/\s*(?:°\s*C|℃)\s*$/i, '').trim();
  if (field === 'humidity') return value.replace(/\s*%?\s*RH\s*$/i, '').replace(/\s*%\s*$/, '').trim();
  if (field === 'airPress') return value.replace(/\s*(?:mbar|hpa|kpa)\s*$/i, '').trim();
  return value;
}

export interface MarkerTableProps {
  readonly markers: readonly MarkerRecord[];
  readonly selectedMarkerId: string | null;
  readonly readOnly?: boolean;
  readonly activeTab: 'marks' | 'eut';
  readonly collapsed: boolean;
  readonly eutInfo: EutDisplayInfo;
  readonly onEutChange?: (field: keyof EutDisplayInfo, value: string) => void;
  readonly finalDetectors: FinalDetectorMode;
  readonly finalRunning?: boolean;
  readonly finalResultsByMarkerId?: ReadonlyMap<string, FinalPointResultDto>;
  readonly onFinalDetectorsChange: (det: FinalDetectorMode) => void;
  readonly onTriggerMarkerFinal: (markerId: string) => void;
  readonly onTabChange: (tab: 'marks' | 'eut') => void;
  readonly onToggleCollapse: () => void;
  readonly onSelectMarker: (id: string) => void;
  readonly onRemoveMarker: (id: string) => void;
}

function formatFreqMhz(freqHz: number): string {
  const mhz = freqHz / 1_000_000;
  return Number(mhz.toFixed(4)).toString();
}

export function MarkerTable(props: MarkerTableProps) {
  const {
    markers,
    selectedMarkerId,
    readOnly = false,
    activeTab,
    collapsed,
    eutInfo,
    onEutChange,
    finalDetectors,
    finalRunning = false,
    finalResultsByMarkerId,
    onFinalDetectorsChange,
    onTriggerMarkerFinal,
    onTabChange,
    onToggleCollapse,
    onSelectMarker,
    onRemoveMarker,
  } = props;

  return (
    <section className="panel ce-bottom-tabs">
      <div className="ce-bt-head">
        <div className="ce-bt-nav" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'marks'}
            onClick={() => onTabChange('marks')}
            className={`ce-bt-tab ${activeTab === 'marks' ? 'is-on' : ''}`}
          >
            <span>实时数据 / Mark 列表</span>
            <span data-testid="marker-count" className="ce-bt-cnt">
              {markers.length} 个标点
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'eut'}
            onClick={() => onTabChange('eut')}
            className={`ce-bt-tab ${activeTab === 'eut' ? 'is-on' : ''}`}
          >
            <span>EUT 与环境信息</span>
          </button>
        </div>

        <div className="ce-bt-tools">
          {activeTab === 'marks' && <>
          <select
            data-testid="select-final-detectors"
            className="ce-bt-det-sel"
            aria-label="双击终测检波器"
            title={readOnly ? '只读旧档不可终测' : '选择双击单点终测的检波器'}
            disabled={readOnly || finalRunning}
            value={finalDetectors}
            onChange={(e) => onFinalDetectorsChange(e.target.value as FinalDetectorMode)}
          >
            <option value="qp_avg">终测: QP + AVG</option>
            <option value="qp">终测: 仅读 QP</option>
            <option value="avg">终测: 仅读 AVG</option>
          </select>
          <span className="ce-bt-hint">单击高亮 · 双击终测</span>
          </>}
          <button
            type="button"
            className="ce-bt-collapse"
            title="折叠/展开底部面板"
            onClick={onToggleCollapse}
          >
            {collapsed ? '展开 ▴' : '收起 ▾'}
          </button>
        </div>
      </div>

      {activeTab === 'marks' ? (
        <div className="ce-bt-pane ce-bt-pane-marks thin-scroll">
          <table data-testid="marker-table" className="ce-bt-table">
            <thead>
              <tr>
                <th className="w-num">序号</th>
                <th>频率 (MHz)</th>
                <th>检波器</th>
                <th>读数</th>
                <th>因子</th>
                <th>实际值 (dBμV)</th>
                <th>限值 (dBμV)</th>
                <th>余量 (dB)</th>
                <th className="w-pf">测点判定</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody>
              {markers.length === 0 ? (
                <tr>
                  <td colSpan={10} className="ce-bt-empty">
                    暂无标点。请先回放/预扫迹线，然后在波形区左键单击选最近点，或右键拖出范围后单击选最小余量点。
                  </td>
                </tr>
              ) : (
                markers.map((mk, idx) => {
                  const isSelected = mk.id === selectedMarkerId;
                  const result = pointResult(mk);
                  const hasLimit = result !== null;
                  const isFail = result === false;
                  const marginCls = !hasLimit ? '' : isFail ? 'ce-m-bad' : 'ce-m-ok';
                  const remarkLabel =
                    mk.pickMode === 'archive'
                      ? mk.remark || '—'
                      : mk.pickMode === 'range-min-margin'
                        ? '范围最小余量'
                        : mk.pickMode === 'auto-peak' ? '自动标点' : '最近点';

                  const finalRes = finalResultsByMarkerId?.get(mk.id);

                  return (
                    <tr
                      key={mk.id}
                      data-testid={`marker-row-${idx}`}
                      onClick={() => onSelectMarker(mk.id)}
                      onDoubleClick={() => {
                        if (!readOnly && !finalRunning) onTriggerMarkerFinal(mk.id);
                      }}
                      className={isSelected ? 'mark-row-selected bg-teal-50' : ''}
                    >
                      <td className="ce-bt-mk">M{idx + 1}</td>
                      <td>
                        <b>{formatFreqMhz(mk.freqHz)}</b>
                      </td>
                      <td>
                        <span className="std-badge std-badge--fam">{mk.detector}</span>
                      </td>
                      <td>{mk.rawDb != null ? formatDb(mk.rawDb) : '—'}</td>
                      <td>{mk.factorDb != null ? formatDb(mk.factorDb) : '—'}</td>
                      <td>
                        <b>{formatDb(mk.readingDb)}</b>
                      </td>
                      <td>
                        {Number.isFinite(mk.limitDb)
                          ? `${formatDb(mk.limitDb)} (${mk.limitSlot})`
                          : `缺失 (${mk.limitSlot})`}
                      </td>
                      <td className={marginCls}>
                        {Number.isFinite(mk.marginDb) ? formatDb(mk.marginDb) : '—'}
                      </td>
                      <td className="w-pf">
                        {hasLimit ? (
                          isFail ? (
                            <span className="std-badge std-badge--void">FAIL</span>
                          ) : (
                            <span className="std-badge std-badge--ok">PASS</span>
                          )
                        ) : (
                          <span className="hint">—</span>
                        )}
                      </td>
                      <td>
                        <span className="inline-flex items-center gap-1.5">
                          <span className={mk.pickMode === 'archive' && mk.remark ? 'font-bold' : ''}>
                            {remarkLabel}
                          </span>
                          {finalRes?.status === 'completed' && (
                            <span
                              data-testid={`marker-final-badge-${idx}`}
                              className="std-badge std-badge--ok"
                              title="已终测（预扫原值保留）"
                            >
                              已终测
                            </span>
                          )}
                          {!readOnly && (
                            <>
                              <button
                                type="button"
                                data-testid={`btn-marker-final-${idx}`}
                                disabled={finalRunning}
                                title="对该频点发起终测"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onTriggerMarkerFinal(mk.id);
                                }}
                                className="rounded border border-teal-200 bg-teal-50 px-1 text-[10.5px] font-semibold text-teal-800 hover:bg-teal-100 disabled:opacity-50"
                              >
                                终测
                              </button>
                              <button
                                type="button"
                                title="删除该标点"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onRemoveMarker(mk.id);
                                }}
                                className="rounded px-1 text-[11px] text-slate-400 hover:bg-red-50 hover:text-red-600"
                              >
                                ×
                              </button>
                            </>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="ce-bt-pane ce-bt-pane-eut thin-scroll">
          <div className="ce-bc-fields ce-eut-rows">
            {eutRows.map((row, rowIdx) => (
              <div key={rowIdx} className={`ce-eut-row ce-eut-cols-${row.length}`}>
                {row.map(([field, label, placeholder, maxLen]) => {
                  const unit = ENV_UNITS[field];
                  return (
                    <label className="ce-ifld" key={field}>
                      <span>{label}</span>
                      {unit ? (
                        <div className="ce-ifld-unit-wrap">
                          <input
                            type="text"
                            inputMode="decimal"
                            maxLength={maxLen ?? 32}
                            readOnly={readOnly}
                            placeholder={readOnly ? '—' : placeholder}
                            value={stripEnvUnit(field, eutInfo[field])}
                            onChange={(event) => {
                              const core = stripEnvUnit(field, event.target.value);
                              onEutChange?.(field, core ? `${core} ${unit}` : '');
                            }}
                          />
                          <em className="ce-ifld-unit">{unit}</em>
                        </div>
                      ) : (
                        <input
                          type="text"
                          list={field === 'line' ? 'ce-line-choices' : undefined}
                          maxLength={maxLen ?? 120}
                          readOnly={readOnly}
                          placeholder={readOnly ? '—' : placeholder}
                          value={eutInfo[field]}
                          onChange={(event) => onEutChange?.(field, event.target.value)}
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            ))}
            <datalist id="ce-line-choices">
              {['L1', 'L2', 'L3', 'N', 'A', 'B', 'CM', 'DM', 'PE', 'P', 'H', 'V'].map((line) => <option key={line} value={line} />)}
            </datalist>
            <div className="ce-eut-row ce-eut-cols-1">
              <label className="ce-ifld ce-ifld-note">
                <span>备注</span>
                <textarea rows={2} maxLength={300} readOnly={readOnly} value={eutInfo.note}
                  placeholder={readOnly ? '—' : '样品工况 / 满载 / 滤波器状态'}
                  onChange={(event) => onEutChange?.('note', event.target.value)} />
              </label>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
