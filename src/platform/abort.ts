/** 读取取消状态，避免 TypeScript 对跨 await 的只读属性做错误收窄。 */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface LinkedAbortSignal {
  signal: AbortSignal;
  dispose(): void;
}

/** 将调用方信号与内部生命周期信号合并，并在启动结束时移除监听。 */
export function linkAbortSignals(external: AbortSignal | undefined, internal: AbortSignal): LinkedAbortSignal {
  if (external === undefined) return { signal: internal, dispose: () => undefined };
  if (external.aborted) return { signal: external, dispose: () => undefined };
  if (internal.aborted) return { signal: internal, dispose: () => undefined };
  const controller = new AbortController();
  const onAbort = (): void => {
    cleanup();
    controller.abort();
  };
  const cleanup = (): void => {
    external.removeEventListener("abort", onAbort);
    internal.removeEventListener("abort", onAbort);
  };
  external.addEventListener("abort", onAbort, { once: true });
  internal.addEventListener("abort", onAbort, { once: true });
  return { signal: controller.signal, dispose: cleanup };
}
