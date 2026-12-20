// Node-only helper for cross-realm option/URL tests (kept in src/testing/ per eslint no-restricted-syntax).
interface NodeVm {
  runInNewContext: (code: string) => unknown;
}

let cachedVm: NodeVm | null = null;

export async function runInForeignRealm(code: string): Promise<unknown> {
  if (!cachedVm) {
    const vmName = 'node:vm';
    cachedVm = (await import(/* @vite-ignore */ vmName)) as NodeVm;
  }
  return cachedVm.runInNewContext(code);
}
