export interface AndroidReaderInvariantFiles {
  stylesCss: string;
  appStoreTs: string;
  mainActivityKt: string;
  pluginKt: string;
  androidManifestXml?: string;
  localReaderScreenTsx?: string;
  localReaderEngineTs?: string;
  tauriLibRs?: string;
  sheetDialogs?: Record<string, string>;
}

export function checkAndroidReaderInvariants(files: AndroidReaderInvariantFiles): string[];
export function loadRepoFiles(repoRoot: string): AndroidReaderInvariantFiles;
