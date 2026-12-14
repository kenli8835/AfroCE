export type Detector = 'PK' | 'AVG' | 'QP';

export type ScaleMode = 'LOG' | 'LIN';

export type ReplayStatus = 'idle' | 'running' | 'paused' | 'completed';

export type PickMode = 'nearest' | 'range-min-margin' | 'auto-peak' | 'archive';

export interface SweepDataset {
  readonly length: number;
  readonly freqHz: Float64Array;
  readonly pk: Float64Array;
  readonly avg: Float64Array;
  readonly qp: Float64Array;
}

export interface LimitSegment {
  readonly f0Hz: number;
  readonly f1Hz: number;
  readonly limitA0: number;
  readonly limitA1: number;
  readonly limitB0: number;
  readonly limitB1: number;
  readonly interp: 'LOG' | 'LIN';
}

export interface LimitCurveSegment {
  readonly f0Hz: number;
  readonly f1Hz: number;
  readonly val0: number;
  readonly val1: number;
  readonly interp: 'LOG' | 'LIN';
}

export interface SingleLimitCurve {
  readonly id: string;
  readonly name: string;
  readonly segments: readonly LimitCurveSegment[];
}

export interface LimitSpec {
  readonly id: string;
  readonly name: string;
  readonly labelA: string;
  readonly labelB: string;
  readonly segments: readonly LimitSegment[];
  readonly curveA?: SingleLimitCurve | null;
  readonly curveB?: SingleLimitCurve | null;
  readonly missingLimitA?: boolean;
  readonly missingLimitB?: boolean;
  readonly missingNotice?: string | null;
}

export interface LimitEvaluation {
  readonly limitA: number;
  readonly limitB: number;
}

export interface Viewport {
  readonly fMinHz: number;
  readonly fMaxHz: number;
  readonly yMinDb: number;
  readonly yMaxDb: number;
}

export interface FrequencyRange {
  readonly startHz: number;
  readonly endHz: number;
}

export interface TraceVisibility {
  readonly pk: boolean;
  readonly avg: boolean;
  readonly qp: boolean;
  readonly limitA: boolean;
  readonly limitB: boolean;
}

export interface MarkerCandidate {
  readonly rawIndex: number;
  readonly freqHz: number;
  readonly detector: Detector;
  readonly readingDb: number;
  readonly rawDb?: number | null;
  readonly factorDb?: number | null;
  readonly limitDb: number;
  readonly limitSlot: 'A' | 'B';
  readonly marginDb: number;
  readonly pass: boolean;
  readonly pickMode: PickMode;
}

export interface MarkerRecord extends MarkerCandidate {
  readonly overload?: boolean;
  readonly finalQp?: boolean;
  readonly targetFreqHz?: number;
  readonly id: string;
  readonly remark?: string;
  readonly archiveChecked?: boolean;
}
