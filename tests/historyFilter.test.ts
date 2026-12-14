import { describe, expect, it } from 'vitest';
import {
  clampPage,
  countPages,
  displayText,
  EMPTY_CELL,
  EMPTY_FILTER,
  FINAL_STATUS_LABEL,
  finalStatusTone,
  formatFreqValue,
  formatLevel,
  formatMargin,
  formatSavedAt,
  labelOf,
  pageRangeLabel,
  validateFilter,
  verdictTone,
} from '../src/domain/historyFilter';

describe('historyFilter 空值与格式化', () => {
  it('空产品/型号显示为破折号，不补造内容', () => {
    expect(displayText('')).toBe(EMPTY_CELL);
    expect(displayText('   ')).toBe(EMPTY_CELL);
    expect(displayText(null)).toBe(EMPTY_CELL);
    expect(displayText(undefined)).toBe(EMPTY_CELL);
    expect(displayText(' 开关电源 ')).toBe('开关电源');
  });

  it('读数两位小数、余量正数带加号、空值为破折号', () => {
    expect(formatLevel(42)).toBe('42.00');
    expect(formatLevel(52.5)).toBe('52.50');
    expect(formatLevel(null)).toBe(EMPTY_CELL);
    expect(formatMargin(6)).toBe('+6.00');
    expect(formatMargin(-3.25)).toBe('-3.25');
    expect(formatMargin(0)).toBe('0.00');
    expect(formatMargin(undefined)).toBe(EMPTY_CELL);
  });

  it('频率按量级取位并去掉尾零', () => {
    expect(formatFreqValue(150_000)).toBe('0.15');
    expect(formatFreqValue(1_000_000)).toBe('1');
    expect(formatFreqValue(1_180_700)).toBe('1.181');
    expect(formatFreqValue(990_000)).toBe('0.99');
    expect(formatFreqValue(-1)).toBe(EMPTY_CELL);
  });

  it('保存时间保留本地时分秒，不做时区换算', () => {
    expect(formatSavedAt('2026-11-24T19:12:33+08:00')).toBe('2026-11-24 19:12:33');
    expect(formatSavedAt('2026-11-24 19:12:33')).toBe('2026-11-24 19:12:33');
    expect(formatSavedAt('')).toBe(EMPTY_CELL);
  });
});

describe('historyFilter 日期校验', () => {
  it('允许留空，格式错要明确报错', () => {
    expect(validateFilter(EMPTY_FILTER)).toBeNull();
    expect(validateFilter({ ...EMPTY_FILTER, dateFrom: '2026-11-20' })).toBeNull();
    expect(validateFilter({ ...EMPTY_FILTER, dateFrom: '2026-13-40' })).toBe(
      '起始日期格式应为 YYYY-MM-DD',
    );
    expect(validateFilter({ ...EMPTY_FILTER, dateTo: '2026/11/20' })).toBe(
      '结束日期格式应为 YYYY-MM-DD',
    );
    expect(
      validateFilter({ ...EMPTY_FILTER, dateFrom: '2026-11-22', dateTo: '2026-11-18' }),
    ).toBe('起始日期不能晚于结束日期');
    expect(
      validateFilter({ ...EMPTY_FILTER, dateFrom: '2026-11-20', dateTo: '2026-11-20' }),
    ).toBeNull();
  });
});

describe('historyFilter 分页', () => {
  it('页数向上取整，空库仍有 1 页', () => {
    expect(countPages(0, 20)).toBe(1);
    expect(countPages(1, 20)).toBe(1);
    expect(countPages(21, 20)).toBe(2);
    expect(countPages(15, 4)).toBe(4);
    expect(countPages(5, 0)).toBe(5);
  });

  it('页码被夹回有效范围', () => {
    expect(clampPage(9, 15, 4)).toBe(4);
    expect(clampPage(0, 15, 4)).toBe(1);
    expect(clampPage(-3, 0, 20)).toBe(1);
    expect(clampPage(Number.NaN, 15, 4)).toBe(1);
  });

  it('区间文案覆盖首页、中间页、末页与空库', () => {
    expect(pageRangeLabel(1, 20, 0)).toBe('共 0 条');
    expect(pageRangeLabel(1, 20, 45)).toBe('第 1–20 条 / 共 45 条');
    expect(pageRangeLabel(2, 20, 45)).toBe('第 21–40 条 / 共 45 条');
    expect(pageRangeLabel(3, 20, 45)).toBe('第 41–45 条 / 共 45 条');
  });
});

describe('historyFilter 判定着色与标签', () => {
  it('失败/取消/未测/未选测各有色调，未知值降级为灰', () => {
    expect(verdictTone('pass')).toBe('pass');
    expect(verdictTone('fail')).toBe('fail');
    expect(verdictTone('failed')).toBe('fail');
    expect(verdictTone('cancelled')).toBe('warn');
    expect(verdictTone('not_measured')).toBe('warn');
    expect(verdictTone('not_selected')).toBe('muted');
    expect(verdictTone('whatever')).toBe('muted');
  });

  it('终测状态色调与文案对齐后端枚举', () => {
    expect(finalStatusTone('completed')).toBe('pass');
    expect(finalStatusTone('partial_failed')).toBe('fail');
    expect(finalStatusTone('cancelled')).toBe('warn');
    expect(labelOf(FINAL_STATUS_LABEL, 'partial_failed')).toBe('部分测点失败');
    expect(labelOf(FINAL_STATUS_LABEL, 'unknown_status')).toBe('unknown_status');
  });
});
