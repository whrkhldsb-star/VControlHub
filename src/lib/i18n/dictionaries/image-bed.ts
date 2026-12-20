/**
 * i18n dictionary: `imageBed.*`.
 *
 * Edit keys here, then run `npm run i18n:compile` to rebuild the browser catalogs.
 */

export const zh: Record<string, string> = {
	"imageBed.preview.copyLink": "复制外链",
	"imageBed.toast.batchError": "批量操作出错",
	"imageBed.toast.copyFailed": "复制失败",
	"imageBed.toast.deleteError": "删除出错",
	"imageBed.toast.deleted": "已删除",
	"imageBed.toast.deletedCleanupPending": "图片已删除，但有文件没能清理，已记入审计日志，可稍后让管理员处理",
	"imageBed.toast.batchPartial": "已删除 {deleted} 张，{failed} 张删除失败；失败的仍保持选中，可以重试",
	"imageBed.toast.fetchNodesFailed": "获取存储节点失败",
	"imageBed.toast.fetchListFailed": "获取图片列表失败",
	"imageBed.toast.fetchStatsFailed": "获取统计信息失败",
	"imageBed.toast.htmlCopied": "HTML 已复制",
	"imageBed.toast.markdownCopied": "Markdown 已复制",
	"imageBed.toast.noPublishNodes": "暂无可发布的存储节点",
	"imageBed.toast.publishError": "发布出错",
	"imageBed.toast.published": "已从云盘添加图片",
	"imageBed.toast.reused": "已复用相同图片，保留原文件名和相册",
	"imageBed.toast.privateImage": "仅授权用户可查看，可在图片列表中设为公开",
	"imageBed.toast.publicImage": "公开链接",
	"imageBed.toast.selectFirst": "请先选择图片",
	"imageBed.toast.urlCopied": "外链已复制",
};

export const en: Record<string, string> = {
	"imageBed.preview.copyLink": "Copy link",
	"imageBed.toast.batchError": "Batch operation failed",
	"imageBed.toast.copyFailed": "Copy failed",
	"imageBed.toast.deleteError": "Delete failed",
	"imageBed.toast.deleted": "Deleted",
	"imageBed.toast.deletedCleanupPending": "The image was deleted, but some of its files could not be removed. This is in the audit log for an administrator.",
	"imageBed.toast.batchPartial": "Deleted {deleted}; {failed} could not be deleted. They stay selected so you can try again.",
	"imageBed.toast.fetchNodesFailed": "Failed to load storage nodes",
	"imageBed.toast.fetchListFailed": "Failed to load image list",
	"imageBed.toast.fetchStatsFailed": "Failed to load statistics",
	"imageBed.toast.htmlCopied": "HTML copied",
	"imageBed.toast.markdownCopied": "Markdown copied",
	"imageBed.toast.noPublishNodes": "No storage nodes available for publishing",
	"imageBed.toast.publishError": "Publish failed",
	"imageBed.toast.published": "Added from storage",
	"imageBed.toast.reused": "Reused a matching image with its original name and album",
	"imageBed.toast.privateImage": "Private. Make it public in the image list to share it",
	"imageBed.toast.publicImage": "Public link",
	"imageBed.toast.selectFirst": "Please select images first",
	"imageBed.toast.urlCopied": "URL copied",
};
