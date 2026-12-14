import { describe, expect, it } from 'vitest';
import {
  createFinalSession,
  createFinalTaskOrigin,
  isCurrentSession,
  nextFinalSession,
  saveBindingRejection,
  shouldApplyTaskResponse,
  shouldReleaseLateTask,
} from '../src/domain/finalSession';

describe('finalSession 会话绑定', () => {
  it('同一会话内的创建/轮询响应可以改写界面', () => {
    const session = createFinalSession('offline');
    const origin = createFinalTaskOrigin(session, 'final_1');
    expect(isCurrentSession(session, origin)).toBe(true);
    expect(shouldApplyTaskResponse(session, origin)).toBe(true);
    expect(shouldReleaseLateTask(session, origin)).toBe(false);
    expect(saveBindingRejection(session, origin)).toBeNull();
  });

  it('切换模式后旧的离线结果不能保存，迟到的任务响应被拒绝并释放', () => {
    const offline = createFinalSession('offline');
    const origin = createFinalTaskOrigin(offline, 'final_offline');
    const service = nextFinalSession(offline, 'service');
    expect(service.sessionId).toBe(offline.sessionId + 1);
    expect(shouldApplyTaskResponse(service, origin)).toBe(false);
    expect(shouldReleaseLateTask(service, origin)).toBe(true);
    expect(saveBindingRejection(service, origin)).toBe('stale-session');
  });

  it('服务模式重置或开始新预扫，旧会话的服务结果不能保存', () => {
    const first = createFinalSession('service', 'ce_task_1');
    const origin = createFinalTaskOrigin(first, 'final_service_1');
    const reset = nextFinalSession(first, 'service');
    expect(saveBindingRejection(reset, origin)).toBe('stale-session');

    const secondRun = nextFinalSession(first, 'service', 'ce_task_2');
    const secondOrigin = createFinalTaskOrigin(secondRun, 'final_service_2');
    expect(saveBindingRejection(secondRun, origin)).toBe('stale-session');
    expect(saveBindingRejection(secondRun, secondOrigin)).toBeNull();
  });

  it('未换代会话但预扫任务变了，按发起时的预扫归属判定为过期', () => {
    const session = createFinalSession('service', 'ce_task_1');
    const origin = createFinalTaskOrigin(session, 'final_service_1');
    const rebound = { ...session, prescanTaskId: 'ce_task_9' };
    expect(shouldApplyTaskResponse(rebound, origin)).toBe(false);
    expect(saveBindingRejection(rebound, origin)).toBe('prescan-changed');
  });

  it('未换代会话但模式变了，按模式归属判定', () => {
    const session = createFinalSession('offline');
    const origin = createFinalTaskOrigin(session, 'final_x');
    const switched = { ...session, mode: 'service' as const };
    expect(saveBindingRejection(switched, origin)).toBe('mode-changed');
  });

  it('没有任务归属时一律拒绝保存', () => {
    const session = createFinalSession('offline');
    expect(isCurrentSession(session, null)).toBe(false);
    expect(saveBindingRejection(session, null)).toBe('stale-session');
    expect(shouldApplyTaskResponse(session, undefined)).toBe(false);
    expect(shouldReleaseLateTask(session, undefined)).toBe(true);
  });
});
