/**
 * i18n dictionary: `mediaScanButton.*`.
 *
 * Edit keys here, then run `npm run i18n:compile` to rebuild the browser catalogs.
 */

export const zh: Record<string, string> = {
  "mediaScanButton.error": "扫描媒体索引失败",
  "mediaScanButton.idle": "扫描媒体索引",
  "mediaScanButton.summaryRemoved": "扫描完成：发现 {scanned} 个媒体文件，更新 {upserted} 条索引，清理 {removed} 条失效索引",
  "mediaScanButton.scanning": "正在扫描…",
  "mediaScanButton.stage.indexing": "第 1 步，共 2 步：正在索引存储文件夹…（已用 {seconds} 秒）",
  "mediaScanButton.stage.scanning": "第 2 步，共 2 步：正在扫描媒体文件…（已用 {seconds} 秒）",
  "mediaScanButton.details": "新增 {created} 条，更新 {updated} 条，未变 {unchanged} 条；图片 {images}、视频 {videos}、音频 {audio}；索引了 {folders} 个文件夹，用时 {seconds} 秒。",
  "mediaScanButton.summary": "扫描完成：发现 {scanned} 个媒体文件，更新 {upserted} 条索引",
  "mediaScanButton.partialLimit": "已索引 {directories} 个文件夹，达到本次的时间或数量上限。请在“文件”中打开范围较小的文件夹并索引其子文件夹。",
  "mediaScanButton.partialDepth": "已索引 {directories} 个文件夹，达到子文件夹深度上限。请在“文件”中打开更深一层的文件夹并从那里索引。",
  "mediaScanButton.partialErrors": "文件索引可能不完整：已索引 {directories} 个文件夹，其中 {errors} 个文件夹无法读取，其中的媒体未被收录。请检查存储节点后重新扫描。",
};

export const en: Record<string, string> = {
  "mediaScanButton.error": "Failed to scan media index",
  "mediaScanButton.idle": "Scan media index",
  "mediaScanButton.summaryRemoved": "Scan complete: found {scanned} media {scanned|file|files}, updated {upserted} index {upserted|entry|entries}, cleaned {removed} stale index {removed|entry|entries}",
  "mediaScanButton.scanning": "Scanning…",
  "mediaScanButton.stage.indexing": "Step 1 of 2: indexing storage folders… ({seconds} s)",
  "mediaScanButton.stage.scanning": "Step 2 of 2: scanning media files… ({seconds} s)",
  "mediaScanButton.details": "{created} new, {updated} updated, {unchanged} unchanged; {images} {images|image|images}, {videos} {videos|video|videos}, {audio} audio; {folders} {folders|folder|folders} indexed in {seconds} s.",
  "mediaScanButton.summary": "Scan complete: found {scanned} media {scanned|file|files}, updated {upserted} index {upserted|entry|entries}",
  "mediaScanButton.partialLimit": "Partial index: the time or folder limit was reached after {directories} {directories|folder|folders}. Open a narrower folder in Files and index its subfolders.",
  "mediaScanButton.partialDepth": "Partial index: the depth limit was reached after {directories} {directories|folder|folders}. Open a deeper folder in Files and index its subfolders there.",
  "mediaScanButton.partialErrors": "The file index may be partial: {directories} {directories|folder|folders} indexed, {errors} could not be read and their media is not included. Check the storage node, then scan again.",
};
