import { isValidExecutionContextId, type CDP } from '../cdp.js';
import type { Endpoint } from '../discovery.js';
import type { PageSession, TranslateFn } from './types.js';

export interface PreflightProbeDeps {
  getPages: () => Iterable<PageSession>;
  getEndpoint: () => Endpoint | undefined;
  discoverEndpoint: () => Promise<Endpoint | undefined>;
  getActiveSshWindowsSummary: () => { count: number; hosts: string[] };
  invokeIsolatedEvaluate: (cdp: CDP, expression: string, contextId: number) => Promise<any>;
  t: TranslateFn;
}

export function buildRunningAgentTaskProbeScript(streamingBusyMsg: string, agentBusyMsg: string): string {
  return `(() => {
    const engineState = globalThis.__GRAVITYBOX_ENGINE_V1__?.draftState?.();
    if (engineState?.generating) return { busy: true, checked: true, reason: ${JSON.stringify(streamingBusyMsg)} };
    const rendered = e => !!e?.getClientRects?.().length && getComputedStyle(e).visibility !== 'hidden';
    const hasIdleBanner = [...document.querySelectorAll('[data-testid="idle-status-text"]')].some(e => rendered(e) && !!(e.textContent || '').trim());
    const hasTurnSignal = [...document.querySelectorAll('[data-testid="input-cancel-button"],[data-state="streaming"],[data-streaming="true"],[data-testid="agent-loading"],[data-testid="browser-subagent-thinking"],[data-testid="running-subagent-steps-toggle"],[data-testid="running-subagent-browser-steps"]')].some(e => {
      if (!rendered(e)) return false;
      const tid = e.getAttribute('data-testid') || '';
      if (tid === 'agent-loading' && hasIdleBanner) return false;
      if (tid !== 'input-cancel-button' && e.closest?.('[data-testid="idle-status-text"],[data-testid="running-items-card"]')) return false;
      return true;
    });
    if (hasTurnSignal) return { busy: true, checked: true, reason: ${JSON.stringify(agentBusyMsg)} };
    const stopBtn = [...document.querySelectorAll('button,[role="button"],[data-testid="input-cancel-button"]')].some(e => {
      if (!rendered(e)) return false;
      if (e.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-select-popup],[data-testid="running-row"],[data-testid="running-selection-bar"]')) return false;
      const tid = (e.getAttribute('data-testid') || '').toLowerCase();
      if (tid === 'input-cancel-button') return true;
      const cls = typeof e.className === 'string' ? e.className.toLowerCase() : '';
      if (/(?:voice|dictat|microphone|audio-record|speech|record-audio)/i.test(tid + ' ' + cls)) return false;
      const label = (e.getAttribute('aria-label') || e.getAttribute('title') || e.textContent || '').trim();
      if (/(?:voice|dictat|recording|microphone|语音|录音|听写|麦克风)/i.test(label)) return false;
      if (/^(?:Stop generating|Cancel generation|Stop subagent|Cancel\\s*[（(][^）)]+[）)]|停止生成|取消生成|终止生成|停止子智能体|取消\\s*[（(][^）)]+[）)])$/i.test(label)) return true;
      if (/(?:stop|cancel)\\s*(?:generation|generating|streaming|agent|response)/i.test(label)) return true;
      if (/^(?:Stop|Interrupt|停止|中断)$/i.test(label) && Boolean(e.closest?.('[data-testid="agent-input-box"],.surface-composer'))) return true;
      return false;
    });
    if (stopBtn) return { busy: true, checked: true, reason: ${JSON.stringify(agentBusyMsg)} };
    return { busy: false, checked: true };
  })()`;
}

/**
 * 独立于汉化引擎的维护态/草稿只读探针：
 * 优先兼容已加载引擎的 maintenanceState()；在纯 HUD / 观察模式下退回等价自包含只读 DOM 检查。
 */
export const MAINTENANCE_PREFLIGHT_PROBE_SCRIPT = `(() => {
  const fromEngine = globalThis.__GRAVITYBOX_ENGINE_V1__?.maintenanceState?.();
  if (fromEngine && typeof fromEngine === 'object') return fromEngine;
  const rendered = e => !!e?.getClientRects?.().length && getComputedStyle(e).visibility !== 'hidden';
  const visibleUi = e => {
    if (!e || !rendered(e)) return false;
    const style = getComputedStyle(e);
    return style.display !== 'none' && Number(style.opacity || '1') !== 0;
  };
  const draft = [...document.querySelectorAll('input,textarea,[contenteditable]:not([contenteditable="false"])')].some(
    e => rendered(e) && !e.readOnly && !e.disabled && !['button','submit','reset','checkbox','radio','range','hidden','file'].includes(e.type) && Boolean((e.value ?? e.textContent ?? '').trim())
  );
  const attachments =
    [...document.querySelectorAll('input[type="file"]')].some(e => (e.files?.length ?? 0) > 0) ||
    [...document.querySelectorAll('[data-testid*="attachment"],[data-testid*="file-chip"]')].some(rendered);
  const unsaved = [...document.querySelectorAll('.tab.dirty,[data-dirty="true"],[role="tab"][aria-label*="unsaved" i]')].some(rendered);
  const generating = [...document.querySelectorAll('button,[role="button"]')].some(e => {
    if (!rendered(e)) return false;
    if (e.getAttribute('data-testid') === 'input-cancel-button') return true;
    const label = (e.getAttribute('aria-label') || e.getAttribute('title') || e.textContent || '').trim();
    if (/^(?:Stop generating|Cancel generation|Cancel\\s*[（(][^）)]+[）)]|停止生成|取消生成|终止生成|取消\\s*[（(][^）)]+[）)])$/i.test(label)) return true;
    if (/^(?:Stop|停止)$/i.test(label) && Boolean(e.closest?.('[data-testid="agent-input-box"],.surface-composer'))) return true;
    return false;
  });
  const modalOpen = [...document.querySelectorAll('[role="dialog"],[role="menu"]')].some(visibleUi);
  return { busy: draft || attachments || unsaved || generating || modalOpen, draft, attachments, unsaved, generating };
})()`;

export class PreflightProbe {
  constructor(private readonly deps: PreflightProbeDeps) {}

  async hasRunningAgentTask(): Promise<{ busy: boolean; checked?: boolean; reason?: string }> {
    let checked = false;
    const script = buildRunningAgentTaskProbeScript(
      this.deps.t('controller.task.streaming_busy'),
      this.deps.t('controller.task.agent_busy')
    );
    for (const page of this.deps.getPages()) {
      const pageCtxId = page.contextId;
      if (!isValidExecutionContextId(pageCtxId) || page.detaching) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          this.deps.invokeIsolatedEvaluate(page.cdp, script, pageCtxId),
          new Promise<{ busy: boolean; checked: boolean }>(resolve => {
            timer = setTimeout(() => resolve({ busy: false, checked: false }), 600);
          }),
        ]);
        if (res?.checked) checked = true;
        if (res?.busy) return res;
      } catch {
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { busy: false, checked };
  }

  async maintenancePreflight(): Promise<{ ok: true; pid: number; activeSshWindowsCount: number; activeSshHosts: string[] }> {
    const sshSummary = this.deps.getActiveSshWindowsSummary();
    const currentEndpoint = this.deps.getEndpoint();
    const pages = [...this.deps.getPages()];
    if (!currentEndpoint || !pages.length) {
      return { ok: true, pid: 0, activeSshWindowsCount: sshSummary.count, activeSshHosts: sshSummary.hosts };
    }
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint || endpoint.pid !== currentEndpoint.pid) {
      return { ok: true, pid: endpoint?.pid ?? 0, activeSshWindowsCount: sshSummary.count, activeSshHosts: sshSummary.hosts };
    }
    const agentTask = await this.hasRunningAgentTask();
    if (agentTask.busy) {
      throw new Error(
        agentTask.reason
          ? this.deps.t('controller.preflight.reason_wait', { reason: agentTask.reason })
          : this.deps.t('controller.preflight.task_wait')
      );
    }
    for (const page of pages) {
      const pageCtxId = page.contextId;
      if (!isValidExecutionContextId(pageCtxId) || page.detaching) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let state: { busy?: boolean } | undefined;
      try {
        state = await Promise.race([
          this.deps.invokeIsolatedEvaluate(page.cdp, MAINTENANCE_PREFLIGHT_PROBE_SCRIPT, pageCtxId),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), 1500);
          }),
        ]);
      } catch {
        continue;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (state?.busy) throw new Error(this.deps.t('controller.preflight.save_drafts'));
    }
    return { ok: true, pid: endpoint.pid, activeSshWindowsCount: sshSummary.count, activeSshHosts: sshSummary.hosts };
  }
}
