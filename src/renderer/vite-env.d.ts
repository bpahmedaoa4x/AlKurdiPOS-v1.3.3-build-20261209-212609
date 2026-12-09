/// <reference types="vite/client" />

interface Window {
  alkurdiApi: {
    invoke: <T = any>(channel: string, ...args: any[]) => Promise<T>;
  };
}
