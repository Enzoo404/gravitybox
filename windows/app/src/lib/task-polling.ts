export interface BackendTaskItem {
  id: string;
  state: string;
  message?: string;
  error?: string;
  result?: Record<string, unknown>;
}

export type TaskPollOutcome =
  | { status: 'succeeded'; task: BackendTaskItem; message?: string }
  | { status: 'partial'; task: BackendTaskItem; message: string }
  | {
      status: 'failed';
      task: BackendTaskItem;
      state: 'failed' | 'cancelled' | 'interrupted' | 'error' | 'unknown';
      message: string;
    }
  | { status: 'missing'; message: string }
  | { status: 'timeout'; message: string }
  | { status: 'aborted' };

export interface PollBackendTaskOptions {
  taskId: string;
  fetchTaskList: () => Promise<{ tasks?: BackendTaskItem[] } | null>;
  isActive: () => boolean;
  timeoutMs: number;
  pollIntervalMs?: number;
  maxMissingPolls?: number;
  messages: {
    incomplete: string;
    partialFallback: string;
    interruptedFallback: string;
    missing: string;
    timeout: string;
  };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function classifyTaskTerminalState(
  task: BackendTaskItem,
  messages: Pick<PollBackendTaskOptions['messages'], 'incomplete' | 'partialFallback' | 'interruptedFallback'>,
): Exclude<TaskPollOutcome, { status: 'missing' } | { status: 'timeout' } | { status: 'aborted' }> | null {
  const state = (task.state || '').trim().toLowerCase();
  if (state === 'running') {
    return null;
  }
  const detail = (task.error || task.message || '').trim();
  if (state === 'succeeded') {
    return {
      status: 'succeeded',
      task,
      ...(task.message ? { message: task.message } : {}),
    };
  }
  if (state === 'partial') {
    return {
      status: 'partial',
      task,
      message: detail || messages.partialFallback,
    };
  }
  if (state === 'interrupted') {
    return {
      status: 'failed',
      task,
      state: 'interrupted',
      message: detail || messages.interruptedFallback,
    };
  }
  if (state === 'failed' || state === 'cancelled' || state === 'error') {
    return {
      status: 'failed',
      task,
      state,
      message: detail || messages.incomplete,
    };
  }
  return {
    status: 'failed',
    task,
    state: 'unknown',
    message: detail || messages.incomplete,
  };
}

export async function pollBackendTaskUntilDone(options: PollBackendTaskOptions): Promise<TaskPollOutcome> {
  const {
    taskId,
    fetchTaskList,
    isActive,
    timeoutMs,
    pollIntervalMs = 450,
    maxMissingPolls = 5,
    messages,
    sleep = defaultSleep,
    now = Date.now,
  } = options;

  const deadline = now() + timeoutMs;
  let consecutiveMissing = 0;

  while (now() < deadline) {
    if (!isActive()) return { status: 'aborted' };
    await sleep(pollIntervalMs);
    if (!isActive()) return { status: 'aborted' };

    let list: { tasks?: BackendTaskItem[] } | null = null;
    try {
      list = await fetchTaskList();
    } catch {
      list = null;
    }
    if (!isActive()) return { status: 'aborted' };
    if (!list) continue;

    const tasks = Array.isArray(list.tasks) ? list.tasks : [];
    const task = tasks.find((item) => item.id === taskId);
    if (!task) {
      consecutiveMissing += 1;
      if (consecutiveMissing >= maxMissingPolls) {
        return { status: 'missing', message: messages.missing };
      }
      continue;
    }

    consecutiveMissing = 0;
    const classified = classifyTaskTerminalState(task, messages);
    if (classified) {
      return classified;
    }
  }

  if (!isActive()) return { status: 'aborted' };
  return { status: 'timeout', message: messages.timeout };
}
