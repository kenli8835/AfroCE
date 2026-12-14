import type { WorkbenchConfig } from '../domain/workbenchConfig';

export async function fetchWorkbenchConfig(
  config?: WorkbenchConfig,
  options?: { keepalive?: boolean },
): Promise<WorkbenchConfig> {
  const response = await fetch('./api/v1/workbench-config', config ? {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
    keepalive: options?.keepalive,
  } : undefined);
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const reason = typeof details?.detail === 'string' ? details.detail
      : Array.isArray(details?.detail) ? details.detail.map((item: { msg?: string }) => item.msg).filter(Boolean).join('；') : '';
    throw new Error(`无法${config ? '保存' : '读取'}工作台配置（HTTP ${response.status}）${reason ? '：' + reason : ''}`);
  }
  return (await response.json()) as WorkbenchConfig;
}
