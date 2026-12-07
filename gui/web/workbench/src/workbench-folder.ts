import { isMap, parseAllDocuments } from 'yaml';

export type FolderPicker = Window & {
  showDirectoryPicker?(options: { mode: 'readwrite' }): Promise<Folder>;
};

export type Folder = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemHandle>;
};

export type FallbackFolder = {
  name: string;
  files: File[];
};

const YAML_FILE_PATTERN = /\.ya?ml$/i;

export function canPickFolder(win: FolderPicker = window as FolderPicker): boolean {
  return typeof win.showDirectoryPicker === 'function';
}

export function isYamlFilename(name: string): boolean {
  return YAML_FILE_PATTERN.test(name);
}

function inspectScenarioYaml(yaml: string): string | null {
  const docs = parseAllDocuments(yaml);
  if (docs.length === 0) return 'This YAML file is empty.';
  if (docs.length > 1) return 'A scenario YAML file must contain exactly one document.';
  const doc = docs[0];
  if (doc.errors.length > 0) return `YAML syntax error: ${doc.errors[0].message}`;
  if (!isMap(doc.contents) || !doc.has('vehicle_sil_scenario')) {
    return 'A scenario YAML file needs the vehicle_sil_scenario key.';
  }
  return null;
}

export function isScenarioYamlText(yaml: string): boolean {
  return inspectScenarioYaml(yaml) === null;
}

export async function isScenarioFile(file: File): Promise<boolean> {
  return isScenarioYamlText(await file.text());
}

export function readFallbackFolder(files: FileList | null): FallbackFolder | null {
  const entries = Array.from(files ?? []);
  if (!entries.length) return null;
  const name = entries[0].webkitRelativePath.split('/')[0];
  return {
    name,
    files: entries.filter((file) => file.webkitRelativePath.split('/').length === 2),
  };
}

export async function listScenarioFilesInFolder(
  folder: Folder | null,
  fallback: FallbackFolder | null,
): Promise<string[]> {
  const names: string[] = [];
  if (folder) {
    for await (const entry of folder.values()) {
      if (
        entry.kind === 'file' &&
        isYamlFilename(entry.name) &&
        (await isScenarioFile(await (await folder.getFileHandle(entry.name)).getFile()))
      ) {
        names.push(entry.name);
      }
    }
  } else if (fallback) {
    for (const file of fallback.files) {
      if (isYamlFilename(file.name) && (await isScenarioFile(file))) names.push(file.name);
    }
  }
  return names.sort((a, b) => a.localeCompare(b));
}

export async function readFolderScenarioFile(
  folder: Folder | null,
  fallback: FallbackFolder | null,
  name: string,
): Promise<File | null> {
  if (!name) return null;
  const file = folder
    ? await (await folder.getFileHandle(name)).getFile()
    : fallback?.files.find((entry) => entry.name === name);
  return file ?? null;
}

export async function readScenarioYamlFile(file: File): Promise<{ name: string; yaml: string }> {
  if (!isYamlFilename(file.name)) throw new Error('Choose a YAML file.');
  const yaml = await file.text();
  const problem = inspectScenarioYaml(yaml);
  if (problem !== null) throw new Error(problem);
  return { name: file.name, yaml };
}

export function validateScenarioForSave(name: string, yaml: string): void {
  if (!isYamlFilename(name) || /[\\/]/.test(name))
    throw new Error('Enter a filename ending in .yaml or .yml.');
  const problem = inspectScenarioYaml(yaml);
  if (problem !== null) throw new Error(problem);
}

export async function writeScenarioToFolder(
  folder: Folder,
  name: string,
  yaml: string,
  confirmReplace: (fileName: string, folderName: string) => boolean,
): Promise<boolean> {
  try {
    await folder.getFileHandle(name);
    if (!confirmReplace(name, folder.name)) return false;
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
  }
  const stream = await (await folder.getFileHandle(name, { create: true })).createWritable();
  try {
    await stream.write(yaml);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => undefined);
    throw error;
  }
  return true;
}

export function downloadScenarioYaml(name: string, yaml: string): void {
  const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
