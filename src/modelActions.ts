/** Transport-independent addon actions shared by Electron IPC and the Node proxy service. */
import * as path from 'node:path';
import type { createModelManager } from './modelManagement';
import { getDiagnostics, clearDiagnostics, getRecentModelNames } from './diagnostics';
import { allocateModelIdentities } from './modelIdentity';
import { nativeCatalogCapabilities, nativeModelExperiments, type CustomModelConfig } from './proxy/modelUtils';
import { getContextInformation } from './chatContext';
import { getLastProxyError } from './proxy/customRequest';

export function createModelActions(
  manager: ReturnType<typeof createModelManager>,
): Record<string, (...args: unknown[]) => unknown> {
  return {
    'storage:get-custom-models': () => {
      const models = manager.store.list();
      const uniqueModels: typeof models = [];
      const seenNames = new Set<string>();
      for (const model of models) {
        if (typeof model.name === 'string' && model.name && !seenNames.has(model.name)) {
          seenNames.add(model.name);
          uniqueModels.push(model);
        }
      }
      let identities: ReturnType<typeof allocateModelIdentities> = [];
      let identityError: string | undefined;
      try {
        identities = allocateModelIdentities(path.dirname(manager.store.filename), uniqueModels);
      } catch (error) {
        identityError =
          (error instanceof Error ? error.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 512) : '') ||
          'Native model identity metadata is unavailable.';
      }
      const byName = new Map(identities.map((identity) => [identity.name, identity]));
      const recent = getRecentModelNames();
      const rank = (name: string) => {
        const index = recent.indexOf(name);
        return index < 0 ? recent.length : index;
      };
      const assignedNames = new Set<string>();
      return models
        .map((model) => {
          const isFirstOccurrence =
            typeof model.name === 'string' && model.name.length > 0 && !assignedNames.has(model.name);
          if (isFirstOccurrence) assignedNames.add(model.name);
          const identity = isFirstOccurrence ? byName.get(model.name) : undefined;
          const capabilities = nativeCatalogCapabilities(model as CustomModelConfig);
          return {
            ...model,
            nativeCatalogId: identity?.catalogId,
            nativeModelId: identity?.placeholderId,
            nativePickerAvailable: !!identity?.placeholderId,
            nativeContextWindow: capabilities.maxTokens,
            nativeMaxOutputTokens: capabilities.maxOutputTokens,
            nativeModelExperiments: nativeModelExperiments(model as CustomModelConfig),
            nativePickerError: identity?.placeholderId
              ? undefined
              : !isFirstOccurrence
                ? 'Duplicate model name in configuration.'
                : identityError || 'Native model picker capacity reached.',
          };
        })
        .sort((a, b) => rank(a.name) - rank(b.name));
    },
    'storage:save-custom-model': manager.saveModel,
    'storage:delete-custom-model': (name: string) => {
      manager.store.delete(name);
      return { success: true };
    },
    'storage:sync-xingchi': (input) => manager.syncXingchi((input || {}) as { apiKey?: string; models?: string[] }),
    'storage:add-xingchi-model': (input) =>
      manager.addXingchiModel(input as Parameters<typeof manager.addXingchiModel>[0]),
    'storage:sync-beeknoee': (input) => manager.syncBeeknoee((input || {}) as { apiKey?: string; models?: string[] }),
    'storage:add-beeknoee-model': (input) =>
      manager.addBeeknoeeModel(input as Parameters<typeof manager.addBeeknoeeModel>[0]),
    'storage:set-xingchi-effort': (input) => {
      const req = (input || {}) as { effort?: string; name?: string; provider?: string };
      const allowed = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      if (!req.effort || !allowed.has(req.effort)) throw new Error('Invalid reasoning effort.');
      const saved = manager.store.list();
      const targetProvider = req.provider || 'xingchi';
      let updated = 0;
      for (const model of saved) {
        if (req.name) {
          if (model.name !== req.name && model.displayName !== req.name && model.externalModelName !== req.name) continue;
        } else if (model.provider !== targetProvider) {
          continue;
        }
        manager.store.save({ ...model, reasoningEffort: req.effort as never });
        updated++;
      }
      return { success: true, effort: req.effort, updated };
    },
    'storage:get-last-proxy-error': () => ({ success: true, error: getLastProxyError() }),
    'storage:get-model-quota': (name?: string) => manager.getModelQuota(typeof name === 'string' ? name : undefined),
    'storage:test-model-connection': manager.testModel,
    'storage:test-model-generation': manager.testGeneration,
    'storage:get-provider-presets': manager.presets,
    'storage:discover-models': manager.discoverModels,
    'storage:export-custom-models': () => manager.store.export(),
    'storage:get-diagnostics': () => ({ success: true, ...getDiagnostics() }),
    'storage:clear-diagnostics': () => {
      clearDiagnostics();
      return { success: true };
    },
    'storage:get-chat-context-usage': (request) =>
      getContextInformation(
        request as Parameters<typeof getContextInformation>[0],
        path.dirname(manager.store.filename),
        manager.store.read(),
      ),
  };
}
