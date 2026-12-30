/** 读取取消状态，避免 TypeScript 对跨 await 的只读属性做错误收窄。 */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
