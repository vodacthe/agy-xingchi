declare namespace NodeJS {
  interface Process extends EventEmitter {
    resourcesPath: string;
  }
  const process: Process;
}

declare class EventEmitter {
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  removeListener(event: string, listener: (...args: any[]) => void): this;
  removeAllListeners(event: string): this;
  emit(event: string, ...args: any[]): boolean;
}

declare module 'electron' {
  export const app: {
    getPath(name: string): string;
    getAppPath(): string;
    whenReady(): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): void;
  };

  export const safeStorage: {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
  };

  export const ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<any>;
  };

  export const ipcMain: {
    handle(channel: string, listener: (...args: any[]) => any): void;
  };

  export const session: {
    defaultSession: {
      webRequest: {
        onBeforeRequest(
          callback: (details: { url: string }, cb: (arg: { cancel?: boolean; redirectURL?: string }) => void) => void,
        ): void;
      };
    };
  };

  export const dialog: {
    showErrorBox(title: string, content: string): void;
  };
}
