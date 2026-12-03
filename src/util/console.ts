/**
 * 第三方库会向 stdout 打日志（MDF 读取器的 "Cache stats" / "Total Rows"）。
 * CLI 的 stdout 必须是纯 JSON，因此在这类调用期间临时接管 console。
 */
export async function withSilencedConsole<T>(fn: () => Promise<T>): Promise<T> {
  const original = { log: console.log, warn: console.warn, info: console.info, debug: console.debug };
  const noop = (): void => {};
  console.log = noop;
  console.warn = noop;
  console.info = noop;
  console.debug = noop;
  try {
    return await fn();
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.info = original.info;
    console.debug = original.debug;
  }
}