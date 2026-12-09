/** Safe access to the Electron preload bridge from renderer code. */
export interface AlkurdiBridge {
  invoke: <T = any>(channel: string, ...args: any[]) => Promise<T>;
  getSessionToken?: () => string;
  setSessionToken?: (token: string) => void;
}

export const BRIDGE_UNAVAILABLE_MESSAGE =
  'تعذر تحميل جسر الاتصال الآمن مع Electron. أغلق البرنامج وافتحه مجدداً. إذا استمرت المشكلة، أرسل ملف renderer-health.log للدعم الفني.';

export function getAlkurdiBridge(): AlkurdiBridge {
  if (typeof window === 'undefined') {
    throw new Error(BRIDGE_UNAVAILABLE_MESSAGE);
  }
  const bridge = (window as Window & { alkurdiApi?: AlkurdiBridge }).alkurdiApi;
  if (!bridge || typeof bridge.invoke !== 'function') {
    throw new Error(BRIDGE_UNAVAILABLE_MESSAGE);
  }
  return bridge;
}

export function hasAlkurdiBridge(): boolean {
  try {
    getAlkurdiBridge();
    return true;
  } catch {
    return false;
  }
}

export function invokeApi<T = any>(channel: string, ...args: any[]): Promise<T> {
  try {
    return getAlkurdiBridge().invoke<T>(channel, ...args);
  } catch (error) {
    return Promise.reject(error);
  }
}
