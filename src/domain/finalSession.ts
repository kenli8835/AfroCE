/**
 * 阶段六：模拟终测的会话绑定判定（纯函数，便于单元测试）。
 *
 * 背景：终测任务、读数与「待保存」状态必须绑定到发起时的模式与预扫会话。
 * 切换模式、重置、开始新预扫都会让旧会话失效，此时迟到的创建/轮询/取消/保存
 * 响应不允许再改写界面；已经发出的保存请求仍按其原始归属（taskId + mode）处理。
 */

export type FinalSessionMode = 'offline' | 'service';

/** 当前前端所处的终测会话：sessionId 单调递增，任何模式/预扫切换都会换一代。 */
export interface FinalSession {
  readonly sessionId: number;
  readonly mode: FinalSessionMode;
  readonly prescanTaskId: string | null;
}

/** 一个终测任务的发起归属，随请求一起传给异步回调用于迟到判定。 */
export interface FinalTaskOrigin {
  readonly sessionId: number;
  readonly mode: FinalSessionMode;
  readonly prescanTaskId: string | null;
  readonly taskId: string;
}

/** 待保存结果与当前会话不匹配的原因。 */
export type SaveBindingRejection = 'stale-session' | 'mode-changed' | 'prescan-changed';

export function createFinalSession(
  mode: FinalSessionMode,
  prescanTaskId: string | null = null,
): FinalSession {
  return { sessionId: 0, mode, prescanTaskId };
}

/** 开新一代会话：模式切换、离线/服务重置、开始新预扫都走这里。 */
export function nextFinalSession(
  prev: FinalSession,
  mode: FinalSessionMode,
  prescanTaskId: string | null = null,
): FinalSession {
  return { sessionId: prev.sessionId + 1, mode, prescanTaskId };
}

export function createFinalTaskOrigin(session: FinalSession, taskId: string): FinalTaskOrigin {
  return {
    sessionId: session.sessionId,
    mode: session.mode,
    prescanTaskId: session.prescanTaskId,
    taskId,
  };
}

/** 仅当响应对应的会话仍是当前会话，才允许它改写界面。 */
export function isCurrentSession(
  session: FinalSession,
  origin: { readonly sessionId: number } | null | undefined,
): boolean {
  return origin != null && origin.sessionId === session.sessionId;
}

/**
 * 创建/轮询/取消响应是否仍属于当前会话。
 * 除了会话代数，还要求模式与预扫任务一致：同一代里预扫任务换了也算过期。
 */
export function shouldApplyTaskResponse(
  session: FinalSession,
  origin: FinalTaskOrigin | null | undefined,
): boolean {
  if (!isCurrentSession(session, origin)) return false;
  const bound = origin as FinalTaskOrigin;
  return bound.mode === session.mode && bound.prescanTaskId === session.prescanTaskId;
}

/** 迟到的创建响应：界面不能采用，但服务端刚建的任务要释放，避免占住活跃任务槽。 */
export function shouldReleaseLateTask(
  session: FinalSession,
  origin: FinalTaskOrigin | null | undefined,
): boolean {
  return !shouldApplyTaskResponse(session, origin);
}

/**
 * 保存前的归属校验：待保存结果必须属于当前会话、当前模式与当前预扫任务。
 * 返回 null 表示允许保存。
 */
export function saveBindingRejection(
  session: FinalSession,
  origin: FinalTaskOrigin | null | undefined,
): SaveBindingRejection | null {
  if (!isCurrentSession(session, origin)) return 'stale-session';
  const bound = origin as FinalTaskOrigin;
  if (bound.mode !== session.mode) return 'mode-changed';
  if (bound.prescanTaskId !== session.prescanTaskId) return 'prescan-changed';
  return null;
}
