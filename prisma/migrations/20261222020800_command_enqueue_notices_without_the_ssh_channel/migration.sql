-- When a command is queued for execution its journal records a notice, stored as the sentence in the platform's
-- language at the time; the requests page recognises the sentence to say it in the reader's language. The notices
-- named the SSH channel, which is not true of a command that runs over an Agent, and now say "background execution".
-- Stored notices get the new wording of their language, so the page still recognises them. Rerunning changes nothing.
UPDATE "execution_logs" SET "summary" = '命令已进入后台执行队列，可在任务中心查看节点状态。'
WHERE "summary" = '命令已进入后台 SSH 执行队列，可在任务中心查看节点状态。';

UPDATE "execution_logs" SET "summary" = 'Command entered the background execution queue; check node status in the task center.'
WHERE "summary" = 'Command entered the background SSH execution queue; check node status in the task center.';

UPDATE "execution_logs" SET "summary" = '审批已通过，任务已进入后台执行队列。'
WHERE "summary" = '审批已通过，任务已进入后台 SSH 执行队列。';

UPDATE "execution_logs" SET "summary" = 'Approval passed; the task entered the background execution queue.'
WHERE "summary" = 'Approval passed; the task entered the background SSH execution queue.';
