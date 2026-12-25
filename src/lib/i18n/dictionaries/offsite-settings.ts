/**
 * i18n dictionary: what is wrong with an offsite backup endpoint, bucket or path prefix. The settings form says it
 * under the field before it asks to confirm, and the save says the same (`src/lib/settings/offsite-fields.ts`).
 */
export const zh: Record<string, string> = {
  "settingsClient.validate.offsite.endpoint.notUrl": "请填写以 http:// 或 https:// 开头的完整地址，例如 https://s3.example.com",
  "settingsClient.validate.offsite.endpoint.credentials": "端点地址里不能带用户名或密码：访问密钥填在下面的两栏",
  "settingsClient.validate.offsite.endpoint.blockedHost": "端点地址不能指向本机（localhost、127.0.0.1）或云元数据地址；内网地址可以",
  "settingsClient.validate.offsite.endpoint.query": "端点地址不能带 ? 或 # 及其后的部分",
  "settingsClient.validate.offsite.bucket.invalid": "存储桶名称为 3–63 个字母、数字、点或连字符，首尾是字母或数字，不能是 IP 地址",
  "settingsClient.validate.offsite.pathPrefix.required": "启用异地备份时请填写路径前缀，例如 vcontrolhub/：没有前缀，清理旧备份会作用于整个存储桶",
};

export const en: Record<string, string> = {
  "settingsClient.validate.offsite.endpoint.notUrl": "Enter a full address starting with http:// or https://, such as https://s3.example.com",
  "settingsClient.validate.offsite.endpoint.credentials": "The endpoint cannot carry a user name or password: put the access keys in the two fields below",
  "settingsClient.validate.offsite.endpoint.blockedHost": "The endpoint cannot point at this machine (localhost, 127.0.0.1) or a cloud metadata address; private network addresses are fine",
  "settingsClient.validate.offsite.endpoint.query": "The endpoint cannot have a ? or # part",
  "settingsClient.validate.offsite.bucket.invalid": "A bucket name has 3–63 letters, digits, dots or hyphens, starts and ends with a letter or digit, and is not an IP address",
  "settingsClient.validate.offsite.pathPrefix.required": "Enter a path prefix such as vcontrolhub/ while offsite backup is on: without one, cleaning up old backups would act on the whole bucket",
};
