/** Addon-owned Electron IPC channels for Antigravity Desktop. */
import { app, ipcMain } from 'electron';
import * as path from 'node:path';
import * as cryptoStore from './cryptoStore';
import { createModelManager } from './modelManagement';
import { createModelActions } from './modelActions';

export function registerCustomModelHandlers(): void {
  const dataDir = path.join(app.getPath('home'), '.gemini', 'antigravity');
  cryptoStore.configureCredentialDirectory(dataDir);
  const manager = createModelManager(dataDir, cryptoStore);
  const handle = (channel: string, action: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        return await action(...args);
      } catch (error) {
        if (channel === 'storage:get-custom-models' || channel === 'storage:export-custom-models') throw error;
        const status = (error as { status?: number }).status;
        return { success: false, error: (error as Error).message, ...(status ? { status } : {}) };
      }
    });
  };
  for (const [channel, action] of Object.entries(createModelActions(manager))) handle(channel, action);
}
