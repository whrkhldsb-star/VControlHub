/**
 * 系统配置导出/导入 — schema 验证测试
 */
import { describe, it, expect } from "vitest";
import {
  EXPORT_SCHEMA_VERSION,
  exportFileSchema,
  importOptionsSchema,
  isSensitiveSettingKey,
} from "@/lib/system/config-schema";

describe("config-schema", () => {
  describe("EXPORT_SCHEMA_VERSION", () => {
    it("should be a positive integer", () => {
      expect(EXPORT_SCHEMA_VERSION).toBeGreaterThan(0);
      expect(Number.isInteger(EXPORT_SCHEMA_VERSION)).toBe(true);
    });
  });

  describe("exportFileSchema", () => {
    it("should validate a minimal valid export file", () => {
      const minimal = {
        schemaVersion: EXPORT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        sourceDomain: "test.example.com",
        tables: {
          roles: [],
          users: [],
          userRoles: [],
          sshKeys: [],
          servers: [],
          storageNodes: [],
          userStorageAccess: [],
          commandTemplates: [],
          quickServices: [],
          playbooks: [],
          alertRules: [],
          settings: [],
          aiProviders: [],
          announcements: [],
          snippets: [],
        },
      };
      const result = exportFileSchema.safeParse(minimal);
      expect(result.success).toBe(true);

      // Packages written before 0.2.11 carry a catalogue of permissions as well: they still import, without it.
      const older = exportFileSchema.parse({ ...minimal, tables: {
        ...minimal.tables, permissions: [{ id: "p", key: "server:read", name: "Read", description: null }], rolePermissions: [{ roleId: "r", permissionId: "p" }],
      } });
      expect(older).toEqual(result.data);
    });

    it("should reject an export file with wrong schema version", () => {
      const bad = {
        schemaVersion: 999,
        exportedAt: new Date().toISOString(),
        sourceDomain: "test",
        tables: {},
      };
      const result = exportFileSchema.safeParse(bad);
      expect(result.success).toBe(false);
    });

    it("should reject an export file missing tables", () => {
      const bad = {
        schemaVersion: EXPORT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        sourceDomain: "test",
      };
      const result = exportFileSchema.safeParse(bad);
      expect(result.success).toBe(false);
    });
  });

  describe("incoming snapshot fields", () => {
    const schema = exportFileSchema.shape.tables;
    const alert = { id: "rule", name: "Rule", metric: "cpu_usage", operator: "gt", threshold: 90, durationSeconds: 0,
      cooldownMinutes: 5, serverIds: [], notifyChannels: ["in_app"], webhookUrl: null, silenceWindows: [], enabled: true, createdAt: "2026-01-01" };
    it.each([{ metric: "unrecognized" }, { operator: "other" }, { threshold: -1 }, { cooldownMinutes: 0 }])("refuses unexecutable alert conditions %j", (fields) => {
      expect(schema.shape.alertRules.safeParse([alert]).success).toBe(true);
      expect(schema.shape.alertRules.safeParse([{ ...alert, ...fields }]).success).toBe(false);
    });

    it("rejects explicit standard secrets, unknown account statuses, invalid content and unusable SSH ports", () => {
      const empty = Object.fromEntries(Object.keys(schema.shape).map((key) => [key, []]));
      const user = { id: "user", username: "operator", displayName: null, status: "ACTIVE", passwordHash: "old-hash", mustChangePassword: false,
        twoFactorEnabled: false, twoFactorSecret: null, preferences: null, createdAt: "2026-01-01" };
      const legacy = { schemaVersion: 1, exportedAt: "2026-01-01", sourceDomain: "test", tables: { ...empty, users: [user] } };
      expect(exportFileSchema.safeParse(legacy).success).toBe(true);
      for (const displayName of ["x".repeat(81), "x".repeat(80) + "\ny"]) {
        const invalid = exportFileSchema.safeParse({ ...legacy, tables: { ...legacy.tables, users: [{ ...user, displayName }] } });
        expect(invalid.error?.issues[0]?.path).toEqual(["tables", "users", 0, "displayName"]);
      }
      for (const [name, normalized] of [[null, null], ["赵  Alice", "赵  Alice"], ["\r\n赵  \t \u2028 Alice\u0085\u2029", "赵 Alice"]]) {
        expect(exportFileSchema.parse({ ...legacy, tables: { ...legacy.tables, users: [{ ...user, displayName: name }] } }).tables.users[0]?.displayName).toBe(normalized);
      }
      const missingSeed = { ...legacy, tables: { ...empty, users: [{ ...user, twoFactorEnabled: true }] } };
      expect(exportFileSchema.safeParse({ ...missingSeed, exportMode: "full" }).success).toBe(false);
      expect(exportFileSchema.safeParse(missingSeed).success).toBe(false);
      expect(exportFileSchema.safeParse({ ...legacy, exportMode: "standard" }).success).toBe(false);
      expect(schema.shape.users.safeParse([{ ...user, status: "unknown" }]).success).toBe(false);
      const server = { id: "server", name: "host", host: "example.test", port: 22, connectionType: "SSH_KEY", username: "root", sshKeyId: null,
        description: null, tags: [], enabled: true, publicUrl: null, fileProxyPort: 0, osDialect: null, osInfo: null, createdAt: "2026-01-01" };
      expect(schema.shape.servers.safeParse([server]).success).toBe(true);
      for (const port of [0, 65536, 2.5]) expect(schema.shape.servers.safeParse([{ ...server, port }]).success).toBe(false);
      const content = { id: "content", title: "Notice", body: "body", level: "info", pinned: false, published: true, startsAt: null,
        expiresAt: null, createdBy: null, createdAt: "2026-01-01" };
      expect(schema.shape.announcements.safeParse([content]).success).toBe(true);
      for (const fields of [{ title: " " }, { body: "" }, { level: "unknown" }]) expect(schema.shape.announcements.safeParse([{ ...content, ...fields }]).success).toBe(false);
    });

    it("holds an imported Windows node to the address rule of a remote-desktop connection", () => {
      const windows = { id: "win", name: "desktop", host: "203.0.113.10", port: 3389, connectionType: "PASSWORD", username: "Administrator", sshKeyId: null,
        description: null, tags: [], enabled: true, publicUrl: null, fileProxyPort: 0, osDialect: null, osInfo: null, createdAt: "2026-01-01",
        operatingSystem: "WINDOWS" };
      const accepts = (fields: Record<string, unknown>) => schema.shape.servers.safeParse([{ ...windows, ...fields }]).success;
      const hostIssue = (fields: Record<string, unknown>) => {
        const result = schema.shape.servers.safeParse([{ ...windows, ...fields }]);
        return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
      };
      // A platform node (also a package without the field): private, VPN, IPv6 and named hosts are fine.
      for (const host of ["203.0.113.10", "10.20.0.5", "fd12::5", "win.corp.example"]) {
        expect(accepts({ host }), host).toBe(true);
        expect(accepts({ host, origin: "PLATFORM" }), host).toBe(true);
      }
      // Never the hub itself, a link-local or a metadata address, whoever registered the node.
      for (const host of ["127.0.0.1", "localhost", "app.localhost", "169.254.169.254", "::1", "0.0.0.0", "fe80::1"]) {
        expect(accepts({ host }), host).toBe(false);
        expect(accepts({ host, origin: "PLATFORM" }), host).toBe(false);
        expect(hostIssue({ host }), host).toContain("0.host");
      }
      // A customer's node stays on a public IPv4 literal.
      expect(accepts({ origin: "CUSTOMER" })).toBe(true);
      for (const host of ["10.20.0.5", "192.168.1.9", "win.corp.example", "fd12::5", "127.0.0.1"]) {
        expect(accepts({ host, origin: "CUSTOMER" }), host).toBe(false);
      }
      // The rule is a desktop's: a Linux node on a private address is not held to it.
      expect(schema.shape.servers.safeParse([{ ...windows, operatingSystem: "LINUX", connectionType: "SSH_KEY", username: "root", port: 22, host: "10.20.0.5", origin: "CUSTOMER" }]).success).toBe(true);
    });
  });

  describe("importOptionsSchema", () => {
    it("should accept default options", () => {
      const opts = {
        dryRun: true,
        overwriteExisting: true,
        importUsers: true,
        importSettings: true,
      };
      const result = importOptionsSchema.safeParse(opts);
      expect(result.success).toBe(true);
    });

    it("should accept minimal options with defaults", () => {
      const opts = { dryRun: false };
      const result = importOptionsSchema.safeParse(opts);
      expect(result.success).toBe(true);
      if (result.success) {
        // Overwriting existing records is opt-in.
        expect(result.data.overwriteExisting).toBe(false);
        expect(result.data.importUsers).toBe(true);
        expect(result.data.importSettings).toBe(true);
      }
    });

    it("should reject non-boolean dryRun", () => {
      const opts = { dryRun: "yes" };
      const result = importOptionsSchema.safeParse(opts);
      expect(result.success).toBe(false);
    });
  });

  describe("isSensitiveSettingKey", () => {
    it("should detect SMTP password key", () => {
      expect(isSensitiveSettingKey("smtp.password")).toBe(true);
    });

    it("should detect Telegram bot token key", () => {
      expect(isSensitiveSettingKey("telegram.botToken")).toBe(true);
    });

    it("should detect S3 secret key", () => {
      expect(isSensitiveSettingKey("offsite.s3SecretKey")).toBe(true);
    });

    it("clears every secret the settings service stores encrypted (H-2)", () => {
      // The real keys: "smtp.pass", not "smtp.password", and the offsite S3 pair.
      for (const key of ["smtp.pass", "offsite.accessKeyId", "offsite.secretAccessKey", "telegram.botToken"]) {
        expect(isSensitiveSettingKey(key)).toBe(true);
      }
      // Policy settings named after passwords are not secrets.
      expect(isSensitiveSettingKey("password.minLength")).toBe(false);
    });

    it("should not flag non-sensitive keys", () => {
      expect(isSensitiveSettingKey("platform.name")).toBe(false);
      expect(isSensitiveSettingKey("smtp.host")).toBe(false);
    });
  });
});
