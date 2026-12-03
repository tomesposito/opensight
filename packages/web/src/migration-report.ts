/** completeImportResult lives in authoring.ts so validateDraft can rebuild a
 * pre-#334 legacy report at load without an import cycle (#402). Re-exported
 * here for the existing bundle-authoring import path. */
export { completeImportResult } from './authoring.js';
