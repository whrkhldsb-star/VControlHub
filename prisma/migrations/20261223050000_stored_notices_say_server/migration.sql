-- A command's journal notices and a download's progress are stored as the sentence in the platform's language at the
-- time and recognised by their text, so that a page can say them in the reader's language. These sentences called a
-- managed machine a node or a VPS and say server now, like every page. Stored ones get the new wording of their
-- language, so they are still recognised. Rerunning changes nothing.
UPDATE "execution_logs" SET "summary" = '命令已进入后台执行队列，可在任务中心查看服务器状态。'
WHERE "summary" = '命令已进入后台执行队列，可在任务中心查看节点状态。';

UPDATE "execution_logs" SET "summary" = 'Command entered the background execution queue; check server status in the task center.'
WHERE "summary" = 'Command entered the background execution queue; check node status in the task center.';

UPDATE "execution_logs" SET "summary" = '执行前服务器连接配置已变更，请核对目标后重新提交。'
WHERE "summary" = '执行前节点连接配置已变更，请核对目标后重新提交。';

UPDATE "download_tasks" SET "progress" = '下载完成，正在传输到目标服务器…'
WHERE "progress" = '下载完成，正在传输到目标 VPS…';

UPDATE "download_tasks" SET "progress" = 'Download completed, transferring to the target server…'
WHERE "progress" = 'Download completed, transferring to the target VPS…';
