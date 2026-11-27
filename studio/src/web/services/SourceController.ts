import {
  DirectoryDataSource,
  FileListDirectoryDataSource,
  type DirectoryFile,
  type ProgressInfo,
} from '@/platform';
import type { LoadingPhase, HistoryItem, HistoryItemKind, ParsedSourceUrl } from '@';
import {
  buildFileUrl,
  buildFolderUrl,
  buildHistoryIdsFromParsed,
  buildHistoryItemFromParsed,
  buildManifestUrl,
  buildSampleUrl,
  canonicalizeLocalSourceUrl,
  getUrlParamFromLocation,
  parseSourceUrl,
  setUrlParamInLocation,
} from '../utils/sourceUrl';
import type { SampleDataset } from '@/platform';
import { getArchiveUrl } from '@/platform';
import { getSampleByIdAsync } from '@/platform';
import {
  createArchiveDataSourceFromFile,
  createArchiveDataSourceFromUrl,
  getArchiveBasename,
  getArchiveKindFromFile,
  getArchiveKindFromMagicBytes,
  getArchiveKindFromUrl,
} from '@/platform';
import { preflightRemoteArchive, translateRemotePreflightFailure } from '@/platform';
import { RemoteManifestDataSource, RosbagDataSource } from '@/platform';
import type { DataSource, RemoteFileEntry } from '@/platform';
import { deleteHandle, getHandle, putHandle } from '@/platform';
import { canUseFileSystemAccess, supportsHandlePersistence, verifyPermission } from '@/platform';

type TFunction = (
  key: string,
  defaultMessageOrValues?: string | Record<string, unknown>,
  valuesArg?: Record<string, unknown>,
) => string;

/** 平台数据模块清单接口（/api/datasets/:dataset/studio-manifest）返回结构 */
interface StudioManifestFile {
  logicalPath: string;
  url: string;
  sizeBytes?: number | null;
  contentType?: string | null;
}

/** 预览构建时记录的 Episode 问题（level=error 表示该 Episode 未生成预览） */
interface StudioManifestIssue {
  source_episode: string;
  episode_index?: number;
  level?: 'error' | 'warning';
  reason: string;
}

interface StudioManifestResponse {
  ok?: boolean;
  name?: string;
  files: StudioManifestFile[];
  status?: string;
  message?: string;
  error?: string;
  issues?: StudioManifestIssue[];
}

export interface SourceControllerDeps {
  // core loader lifecycle
  initialize: (dataSource: DataSource) => Promise<void>;
  reset: () => Promise<void>;

  // loading UI
  upsertTask: (task: {
    id: string;
    title?: string;
    phase: LoadingPhase;
    loaded?: number;
    total?: number;
    message?: string;
    error?: string;
  }) => void;
  completeTask: (id: string) => void;
  failTask: (id: string, error: string) => void;
  clearTasks: () => void;

  // history
  addHistoryItem: (item: {
    id: string;
    kind: HistoryItemKind;
    label: string;
    payload: { url?: string; path?: string; sampleId?: string };
    hasHandle?: boolean;
  }) => void;
  clearHistoryHandleFlag?: (id: string) => void;

  // UI state bridges
  setDatasetLabel: (label: string | undefined) => void;
  setWelcomeRequest: (req: ParsedSourceUrl | null) => void;

  // i18n
  t: TFunction;
  showToast?: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export class SourceController {
  private deps: SourceControllerDeps;
  /** Last URL this controller applied (push/replace/popstate). */
  private lastHandledUrl = '';
  /** Serializes open operations so rapid A→B switches discard stale work. */
  private openGeneration = 0;
  private insecureOriginFallbackNotified = false;

  constructor(deps: SourceControllerDeps) {
    this.deps = deps;
    this.lastHandledUrl = getUrlParamFromLocation() || '';
  }

  private syncUrl(rawUrl: string | null, mode: 'push' | 'replace' = 'replace') {
    setUrlParamInLocation(rawUrl, mode);
    this.lastHandledUrl = rawUrl || '';
  }

  private beginOpen(): number {
    this.openGeneration += 1;
    return this.openGeneration;
  }

  private isOpenCurrent(generation: number): boolean {
    return generation === this.openGeneration;
  }

  private createProgress(taskId: string, title: string) {
    return (info: ProgressInfo) => {
      this.deps.upsertTask({
        id: taskId,
        title,
        phase: info.phase,
        loaded: info.loaded,
        total: info.total,
        message: info.message,
      });
    };
  }

  private async initializeSource(source: DataSource) {
    // Rosbag datasets (raw .mcap files, no meta/info.json) are wrapped in a
    // virtual DataSource that presents LeRobot v2.1 layout. No server-side
    // conversion, no on-disk cache.
    const resolved = await this.maybeWrapRosbag(source);
    await this.deps.initialize(resolved);
  }

  private async maybeWrapRosbag(source: DataSource): Promise<DataSource> {
    if (!source.listPaths) return source;
    try {
      const paths = await source.listPaths();
      const hasInfo = paths.includes('meta/info.json');
      const hasMcap = paths.some((p) => p.toLowerCase().endsWith('.mcap'));
      if (!hasInfo && hasMcap) {
        return new RosbagDataSource(source, paths, { label: 'ROS2 rosbag' });
      }
    } catch (e) {
      console.warn('[studio] rosbag detection failed', e);
    }
    return source;
  }

  private async resetToWelcome(requested: ParsedSourceUrl | null) {
    await this.deps.reset();
    this.deps.clearTasks();
    this.deps.setDatasetLabel(undefined);
    this.deps.setWelcomeRequest(requested);
  }

  private notifyInsecureOriginPickerFallback() {
    if (this.insecureOriginFallbackNotified) return;
    if (typeof window === 'undefined') return;
    if (canUseFileSystemAccess()) return;
    if (typeof window.showDirectoryPicker !== 'function') return;
    this.insecureOriginFallbackNotified = true;
    this.deps.showToast?.(this.tDefault('source.insecureOriginPickerFallback'), 'info');
  }

  async openDirectory() {
    const taskId = 'open-dir';
    try {
      if (canUseFileSystemAccess()) {
        const handle = await window.showDirectoryPicker();
        await this.openDirectoryHandle(handle);
      } else {
        this.notifyInsecureOriginPickerFallback();
        const files = await this.pickDirectoryFilesWithInput();
        await this.openDirectoryFiles(files);
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        const msg = (e as Error).message;
        this.deps.failTask(taskId, msg);
        this.deps.showToast?.(msg, 'error');
        console.error('Failed to select directory', e);
      }
    }
  }

  private pickDirectoryFilesWithInput(): Promise<FileList> {
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.style.display = 'none';
      input.setAttribute('webkitdirectory', '');

      const cleanup = () => {
        if (document.body.contains(input)) {
          document.body.removeChild(input);
        }
      };

      input.onchange = () => {
        const files = input.files;
        cleanup();
        if (files && files.length > 0) {
          resolve(files);
          return;
        }
        reject(new DOMException('Directory selection cancelled', 'AbortError'));
      };

      input.oncancel = () => {
        cleanup();
        reject(new DOMException('Directory selection cancelled', 'AbortError'));
      };

      document.body.appendChild(input);
      input.click();

      setTimeout(cleanup, 60000);
    });
  }

  private getDirectoryLabelFromFiles(files: FileList | File[] | DirectoryFile[]): string {
    const firstFile = Array.from(files as unknown as ArrayLike<File | DirectoryFile>)[0];
    const relativePath =
      firstFile && 'file' in firstFile ? firstFile.path : firstFile?.webkitRelativePath || '';
    const label = relativePath.split('/')[0];
    return (
      label ||
      (firstFile && 'file' in firstFile ? firstFile.file.name : firstFile?.name) ||
      'directory'
    );
  }

  async openDirectoryFiles(files: FileList | File[] | DirectoryFile[]) {
    const taskId = 'open-dir';
    const generation = this.beginOpen();
    try {
      const label = this.getDirectoryLabelFromFiles(files);
      this.deps.setDatasetLabel(label);
      this.deps.upsertTask({ id: taskId, title: label, phase: 'read', loaded: 0, total: 1 });

      const source = new FileListDirectoryDataSource(files);
      await this.initializeSource(source);
      if (!this.isOpenCurrent(generation)) return;
      this.deps.completeTask(taskId);

      const shareUrl = buildFolderUrl(label);
      this.syncUrl(shareUrl, 'push');
      this.deps.addHistoryItem({
        id: `directory:${shareUrl}`,
        kind: 'directory',
        label,
        payload: { path: label, url: shareUrl },
      });
    } catch (e) {
      if (!this.isOpenCurrent(generation)) return;
      const msg = (e as Error).message;
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'error');
      console.error('Failed to initialize selected directory files', e);
    }
  }

  async openDirectoryHandle(handle: FileSystemDirectoryHandle) {
    const taskId = 'open-dir';
    const generation = this.beginOpen();
    try {
      // 顶部展示名优先使用“用户可理解”的来源名称（目录名）
      const label = handle.name;
      this.deps.setDatasetLabel(label);
      this.deps.upsertTask({ id: taskId, title: label, phase: 'read', loaded: 0, total: 1 });
      await this.initializeSource(new DirectoryDataSource(handle));
      if (!this.isOpenCurrent(generation)) return;
      this.deps.completeTask(taskId);

      const shareUrl = buildFolderUrl(handle.name);
      this.syncUrl(shareUrl, 'push');
      const historyId = `directory:${shareUrl}`;
      const hasHandle = await this.persistHandle(historyId, handle);
      this.deps.addHistoryItem({
        id: historyId,
        kind: 'directory',
        label: handle.name,
        payload: { path: handle.name, url: shareUrl },
        ...(hasHandle ? { hasHandle: true } : {}),
      });
    } catch (e) {
      if (!this.isOpenCurrent(generation)) return;
      const msg = (e as Error).message;
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'error');
      console.error('Failed to initialize directory handle', e);
    }
  }

  private async persistHandle(historyId: string, handle: FileSystemHandle): Promise<boolean> {
    if (!supportsHandlePersistence()) return false;
    return putHandle(historyId, handle);
  }

  private async openLocalArchiveWithPicker() {
    const taskId = 'open-local-archive';
    try {
      if (canUseFileSystemAccess() && typeof window.showOpenFilePicker === 'function') {
        const [fileHandle] = await window.showOpenFilePicker({
          types: [
            {
              description: 'LeRobot Archive',
              accept: {
                'application/zip': ['.zip'],
                'application/x-tar': ['.tar'],
                'application/x-gzip': ['.tar.gz', '.tgz'],
              },
            },
          ],
          excludeAcceptAllOption: false,
          multiple: false,
        });
        const file = await fileHandle.getFile();
        await this.openFile(file, fileHandle);
      } else {
        this.notifyInsecureOriginPickerFallback();
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zip,.tar,.tar.gz,.tgz';
        input.style.display = 'none';

        input.onchange = async (e) => {
          const files = (e.target as HTMLInputElement).files;
          if (files && files.length > 0) {
            await this.openFile(files[0]);
          }
        };

        document.body.appendChild(input);
        input.click();

        // Cleanup
        setTimeout(() => {
          if (document.body.contains(input)) {
            document.body.removeChild(input);
          }
        }, 60000);
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        const msg = (e as Error).message;
        this.deps.failTask(taskId, msg);
        this.deps.showToast?.(msg, 'error');
        console.error('Failed to select archive', e);
      }
    }
  }

  async openLocalArchive() {
    await this.openLocalArchiveWithPicker();
  }

  private async getLocalArchiveKind(file: File) {
    const kindFromName = getArchiveKindFromFile(file);
    if (kindFromName) return kindFromName;
    const bytes = new Uint8Array(await file.slice(0, 512).arrayBuffer());
    return getArchiveKindFromMagicBytes(bytes);
  }

  async openFile(file: File, sourceHandle?: FileSystemFileHandle) {
    const taskId = 'open-local-archive';
    const generation = this.beginOpen();
    try {
      this.deps.setDatasetLabel(file.name);

      const kind = await this.getLocalArchiveKind(file);
      const source = createArchiveDataSourceFromFile(
        file,
        this.createProgress(taskId, file.name),
        kind || undefined,
      );
      // 本地文件不易精确进度，total 置空避免 0% 误导
      this.deps.upsertTask({
        id: taskId,
        title: file.name,
        phase: 'download',
        loaded: 0,
        total: undefined,
      });
      await this.initializeSource(source);
      if (!this.isOpenCurrent(generation)) return;
      this.deps.completeTask(taskId);

      const shareUrl = buildFileUrl(file.name);
      this.syncUrl(shareUrl, 'push');
      const historyId = `localArchive:${shareUrl}`;
      const hasHandle = sourceHandle ? await this.persistHandle(historyId, sourceHandle) : false;
      this.deps.addHistoryItem({
        id: historyId,
        kind: 'localArchive',
        label: file.name,
        payload: { path: file.name, url: shareUrl },
        ...(hasHandle ? { hasHandle: true } : {}),
      });
    } catch (e) {
      if (!this.isOpenCurrent(generation)) return;
      const msg = (e as Error).message;
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'error');
      console.error('Failed to initialize file', e);
    }
  }

  async openRemoteArchive(
    httpUrl: string,
    options?: {
      historyMode?: 'push' | 'replace';
      shareUrl?: string;
      label?: string;
      historyKind?: HistoryItemKind;
      sampleId?: string;
    },
  ) {
    const url = (httpUrl || '').trim();
    if (!url) return;

    const taskId = 'open-remote-archive';
    const generation = this.beginOpen();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      const msg = this.tDefault('validation.invalidUrl');
      this.deps.upsertTask({ id: taskId, title: url, phase: 'error', error: msg });
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'warning');
      return;
    }

    const base = getArchiveBasename(url);
    this.deps.setDatasetLabel(options?.label || base || url);

    try {
      this.deps.upsertTask({
        id: taskId,
        title: url,
        phase: 'download',
        loaded: 0,
        total: 0,
        message: this.tDefault('dialogs.remoteArchive.preflight'),
      });
      const pre = await preflightRemoteArchive(url);
      if (!this.isOpenCurrent(generation)) return;
      if (!pre.ok) {
        const friendly = translateRemotePreflightFailure(this.deps.t, pre.failure);
        this.deps.upsertTask({
          id: taskId,
          title: url,
          phase: 'error',
          error: friendly,
          message: undefined,
        });
        this.deps.failTask(taskId, friendly);
        this.deps.showToast?.(friendly, 'error');
        return;
      }
      const kind = getArchiveKindFromUrl(url) || pre.kind;
      if (!kind) {
        const msg = this.tDefault('validation.unsupportedFormat');
        this.deps.upsertTask({ id: taskId, title: url, phase: 'error', error: msg });
        this.deps.failTask(taskId, msg);
        this.deps.showToast?.(msg, 'warning');
        return;
      }

      const source = createArchiveDataSourceFromUrl(url, this.createProgress(taskId, url), kind, {
        accessMode: pre.accessMode,
      });
      this.deps.upsertTask({ id: taskId, title: url, phase: 'download', loaded: 0, total: 0 });
      await this.initializeSource(source);
      if (!this.isOpenCurrent(generation)) return;
      this.deps.completeTask(taskId);

      const canonical = options?.shareUrl || url;
      this.syncUrl(canonical, options?.historyMode || 'replace');

      const historyKind: HistoryItemKind = options?.historyKind || 'remoteArchive';
      const historyId =
        historyKind === 'sample' && options?.sampleId
          ? `sample:${options.sampleId}`
          : historyKind === 'remoteArchive'
            ? `remoteArchive:${canonical}`
            : `remote:${canonical}`;

      this.deps.addHistoryItem({
        id: historyId,
        kind: historyKind,
        label: options?.label || base || url,
        payload: {
          url: canonical,
          ...(historyKind === 'sample' && options?.sampleId ? { sampleId: options.sampleId } : {}),
        },
      });
    } catch (e) {
      if (!this.isOpenCurrent(generation)) return;
      const msg = (e as Error).message;
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'error');
      console.error('Failed to load remote archive', e);
    }
  }

  async openSample(sample: SampleDataset) {
    const shareUrl = buildSampleUrl(sample.id);
    const archiveUrl = getArchiveUrl(sample);
    await this.openRemoteArchive(archiveUrl, {
      shareUrl,
      label: sample.title || sample.name,
      historyMode: 'push',
      historyKind: 'sample',
      sampleId: sample.id,
    });
  }

  /** 打开平台数据模块提供的清单数据集（逐文件流式加载，视频走 HTTP Range） */
  async openManifest(
    manifestUrl: string,
    options?: {
      historyMode?: 'push' | 'replace';
      label?: string;
    },
  ) {
    const url = (manifestUrl || '').trim();
    if (!url) return;

    const taskId = 'open-manifest';
    const generation = this.beginOpen();
    try {
      this.deps.upsertTask({
        id: taskId,
        title: url,
        phase: 'download',
        loaded: 0,
        total: 0,
        message: this.tDefault('dialogs.remoteArchive.preflight'),
      });

      let payload: StudioManifestResponse;
      let firstRequest = true;
      for (;;) {
        if (!this.isOpenCurrent(generation)) return;
        const requestUrl = new URL(url, window.location.origin);
        // Reopening a failed preview explicitly retries; polling never restarts a job.
        if (firstRequest) requestUrl.searchParams.set('retry', '1');
        firstRequest = false;
        const res = await fetch(requestUrl.toString(), { headers: { Accept: 'application/json' } });
        payload = (await res.json()) as StudioManifestResponse;
        if (!this.isOpenCurrent(generation)) return;
        if (!res.ok) throw new Error(payload.error || `HTTP ${res.status} loading manifest`);
        if (res.status !== 202) break;
        this.deps.upsertTask({
          id: taskId, phase: 'download', loaded: 0, total: 0,
          message: payload.message || '正在准备 ROS 2 bag 预览…',
        });
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (!payload || !Array.isArray(payload.files)) {
        throw new Error('Invalid manifest payload');
      }

      // 清单里的文件地址可能是相对路径，统一解析为绝对 URL（数据源校验要求 http(s)）
      const origin = window.location.origin;
      const entries: RemoteFileEntry[] = payload.files.map((file) => ({
        logicalPath: file.logicalPath,
        presignedUrl: new URL(file.url, origin).toString(),
        contentType: file.contentType ?? null,
        sizeBytes: file.sizeBytes ?? null,
      }));

      const label =
        options?.label || payload.name || this.extractManifestName(url) || url;
      this.deps.setDatasetLabel(label);

      const source = new RemoteManifestDataSource(entries);
      await this.initializeSource(source);
      if (!this.isOpenCurrent(generation)) return;
      this.deps.completeTask(taskId);
      // 有问题的 Episode 已在服务端跳过或修复，这里明确告诉用户哪些数据需要复核。
      const issues = Array.isArray(payload.issues) ? payload.issues : [];
      if (issues.length) this.notifyManifestIssues(label, issues);

      const canonical = buildManifestUrl(url);
      this.syncUrl(canonical, options?.historyMode || 'replace');
      this.deps.addHistoryItem({
        id: `manifest:${canonical}`,
        kind: 'manifest',
        label,
        payload: { url: canonical },
      });
    } catch (e) {
      if (!this.isOpenCurrent(generation)) return;
      const msg = (e as Error).message;
      this.deps.failTask(taskId, msg);
      this.deps.showToast?.(msg, 'error');
      console.error('Failed to load manifest dataset', e);
    }
  }

  /**
   * 预览构建会跳过无法处理的 Episode 并保留其余数据。问题清单必须显式展示，
   * 否则用户只会发现少了几段，不知道是数据坏了。
   */
  private notifyManifestIssues(label: string, issues: StudioManifestIssue[]) {
    const failed = issues.filter((issue) => issue.level !== 'warning');
    const detail = issues
      .slice(0, 3)
      .map((issue) => {
        const index = typeof issue.episode_index === 'number' ? `#${issue.episode_index}` : issue.source_episode;
        return `${index}：${issue.reason}`;
      })
      .join('；');
    const suffix = issues.length > 3 ? `；等 ${issues.length} 项` : '';
    const message = failed.length
      ? `${failed.length} 个 Episode 未生成预览，${detail}${suffix}`
      : `${issues.length} 个 Episode 的数据问题已自动修复，${detail}${suffix}`;
    this.deps.showToast?.(message, failed.length ? 'error' : 'warning');
    this.deps.setDatasetLabel(`${label} · ${issues.length} 个 Episode 有问题`);
    console.warn('[studio] rosbag preview issues', issues);
  }

  private extractManifestName(manifestUrl: string): string | undefined {
    try {
      const parsed = new URL(manifestUrl, window.location.origin);
      const match = parsed.pathname.match(/\/api\/datasets\/([^/]+)\/studio-manifest$/);
      return match ? decodeURIComponent(match[1]) : undefined;
    } catch {
      return undefined;
    }
  }

  async openFromUrl(rawUrl: string | null, historyMode: 'push' | 'replace' = 'replace') {
    const parsed = parseSourceUrl(rawUrl || '');
    if (parsed.kind === 'remoteArchive') {
      this.deps.setWelcomeRequest(null);
      await this.openRemoteArchive(parsed.raw, { historyMode });
      return;
    }

    if (parsed.kind === 'manifest' && parsed.manifestUrl) {
      this.deps.setWelcomeRequest(null);
      await this.openManifest(parsed.manifestUrl, { historyMode });
      return;
    }

    if (parsed.kind === 'sample') {
      const sample = parsed.sampleId ? await getSampleByIdAsync(parsed.sampleId) : undefined;
      if (!sample) {
        this.beginOpen();
        const id = parsed.sampleId || parsed.raw;
        this.deps.showToast?.(this.deps.t('dialogs.samples.unknown', { id }), 'error');
        await this.resetToWelcome(parsed);
        if (parsed.raw) this.syncUrl(parsed.raw, historyMode);
        return;
      }
      this.deps.setWelcomeRequest(null);
      await this.openRemoteArchive(getArchiveUrl(sample), {
        shareUrl: buildSampleUrl(sample.id),
        label: sample.name,
        historyMode,
        historyKind: 'sample',
        sampleId: sample.id,
      });
      return;
    }

    if (parsed.kind === 'directory' || parsed.kind === 'localArchive') {
      const restoreResult = await this.tryRestoreFromUrl(parsed, { allowRequest: false });
      const canonicalUrl = canonicalizeLocalSourceUrl(parsed);
      if (restoreResult === 'restored') {
        this.deps.setWelcomeRequest(null);
        if (canonicalUrl) {
          this.syncUrl(canonicalUrl, historyMode);
        }
        return;
      }

      this.beginOpen();
      await this.resetToWelcome({
        ...parsed,
        raw: canonicalUrl,
        restorable: restoreResult === 'needs_gesture',
      });
      if (canonicalUrl) {
        this.syncUrl(canonicalUrl, historyMode);
      } else {
        this.syncUrl(null, historyMode);
      }
      return;
    }

    this.beginOpen();
    await this.resetToWelcome(null);
    this.syncUrl(null, historyMode);
  }

  async restoreFromUrl(parsed: ParsedSourceUrl) {
    const restoreResult = await this.tryRestoreFromUrl(parsed, { allowRequest: true });
    if (restoreResult === 'restored') {
      this.deps.setWelcomeRequest(null);
      return;
    }
    const historyIds = buildHistoryIdsFromParsed(parsed);
    const item = historyIds.length > 0 ? buildHistoryItemFromParsed(parsed, historyIds[0]) : null;
    if (item) {
      await this.fallbackToPicker(item);
    }
  }

  private async resolveStoredHandle(
    parsed: ParsedSourceUrl,
  ): Promise<{ handle: FileSystemHandle; historyId: string } | null> {
    if (!supportsHandlePersistence()) return null;
    for (const historyId of buildHistoryIdsFromParsed(parsed)) {
      const handle = await getHandle(historyId);
      if (handle) return { handle, historyId };
    }
    return null;
  }

  private async openStoredHandle(parsed: ParsedSourceUrl, handle: FileSystemHandle): Promise<void> {
    if (parsed.kind === 'directory' && handle.kind === 'directory') {
      await this.openDirectoryHandle(handle as FileSystemDirectoryHandle);
      return;
    }
    if (parsed.kind === 'localArchive' && handle.kind === 'file') {
      const file = await (handle as FileSystemFileHandle).getFile();
      await this.openFile(file, handle as FileSystemFileHandle);
    }
  }

  async tryRestoreFromUrl(
    parsed: ParsedSourceUrl,
    options: { allowRequest: boolean },
  ): Promise<'restored' | 'needs_gesture' | 'unavailable'> {
    const resolved = await this.resolveStoredHandle(parsed);
    if (!resolved) return 'unavailable';

    const { handle } = resolved;

    try {
      if (typeof handle.queryPermission === 'function') {
        const status = await handle.queryPermission({});
        if (status === 'granted') {
          await this.openStoredHandle(parsed, handle);
          return 'restored';
        }
      }

      if (!options.allowRequest) {
        return 'needs_gesture';
      }

      const granted = await verifyPermission(handle, { mode: 'read' });
      if (granted) {
        await this.openStoredHandle(parsed, handle);
        return 'restored';
      }
      return 'needs_gesture';
    } catch (e) {
      const err = e as Error;
      if (err.name === 'NotFoundError') {
        for (const historyId of buildHistoryIdsFromParsed(parsed)) {
          await deleteHandle(historyId);
        }
        this.deps.clearHistoryHandleFlag?.(buildHistoryIdsFromParsed(parsed)[0] ?? '');
      } else if (err.name !== 'AbortError') {
        this.deps.showToast?.(err.message, 'error');
      }
      return 'unavailable';
    }
  }

  async restoreFromHistory(item: HistoryItem) {
    if (!item.hasHandle || !supportsHandlePersistence()) {
      return this.fallbackToPicker(item);
    }

    let handle = await getHandle(item.id);
    if (!handle && item.payload.url) {
      const parsed = parseSourceUrl(item.payload.url);
      const resolved = await this.resolveStoredHandle(parsed);
      handle = resolved?.handle ?? null;
      if (handle) {
        const restoreResult = await this.tryRestoreFromUrl(parsed, { allowRequest: true });
        if (restoreResult === 'restored') return;
        return this.fallbackToPicker(item);
      }
    }
    if (!handle) {
      this.deps.clearHistoryHandleFlag?.(item.id);
      this.deps.showToast?.(this.tDefault('source.restoreHandleMissing'), 'warning');
      return this.fallbackToPicker(item);
    }

    try {
      const granted = await verifyPermission(handle, { mode: 'read' });
      if (!granted) {
        this.deps.showToast?.(this.tDefault('source.restorePermissionDenied'), 'warning');
        return this.fallbackToPicker(item);
      }

      if (item.kind === 'directory' && handle.kind === 'directory') {
        await this.openDirectoryHandle(handle as FileSystemDirectoryHandle);
        return;
      }

      if (item.kind === 'localArchive' && handle.kind === 'file') {
        const file = await (handle as FileSystemFileHandle).getFile();
        await this.openFile(file, handle as FileSystemFileHandle);
        return;
      }

      await deleteHandle(item.id);
      this.deps.showToast?.(this.tDefault('source.restoreHandleMismatch'), 'warning');
      return this.fallbackToPicker(item);
    } catch (e) {
      const err = e as Error;
      if (err.name === 'NotFoundError') {
        await deleteHandle(item.id);
        this.deps.showToast?.(this.tDefault('source.restoreHandleNotFound'), 'warning');
      } else if (err.name !== 'AbortError') {
        this.deps.showToast?.(err.message, 'error');
      }
      return this.fallbackToPicker(item);
    }
  }

  private async fallbackToPicker(item: HistoryItem) {
    if (item.kind === 'directory') {
      await this.openDirectory();
    } else if (item.kind === 'localArchive') {
      await this.openLocalArchive();
    } else if (item.kind === 'remoteArchive' && item.payload.url) {
      await this.openRemoteArchive(item.payload.url);
    } else if (item.kind === 'manifest' && item.payload.url) {
      const parsed = parseSourceUrl(item.payload.url);
      if (parsed.manifestUrl) await this.openManifest(parsed.manifestUrl);
    } else if (item.kind === 'sample') {
      const sample = item.payload.sampleId
        ? await getSampleByIdAsync(item.payload.sampleId)
        : undefined;
      if (sample) await this.openSample(sample);
    }
  }

  attachPopstateListener() {
    const onPop = () => {
      const next = getUrlParamFromLocation() || '';
      if (next === this.lastHandledUrl) return;
      this.lastHandledUrl = next;
      void this.openFromUrl(next, 'replace');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }

  private tDefault(key: string) {
    return this.deps.t(key);
  }
}
