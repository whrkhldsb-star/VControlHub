import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ServerCardDeleteForm } from "../server-card-delete-form";

describe("the delete confirmation of a server", () => {
  it("[r3] names each storage node that goes through the server and what becomes of it", () => {
    render(
      <ServerCardDeleteForm serverId="srv_1" serverName="prod" looking={false} deleteAction={vi.fn()} onCancel={vi.fn()}
        deleteState={{ relatedStorageCount: 2, relatedStorage: [{ name: "prod 的存储", fate: "deleted" }, { name: "prod drive", fate: "kept" }] }} />,
    );
    const group = screen.getByRole("group", { name: /prod/ });
    expect(group).toHaveTextContent("存储节点“prod 的存储”经这台服务器访问，会随它一起从文件管理中删除；服务器磁盘上的文件不动。");
    expect(group).toHaveTextContent("Agent 的存储“prod drive”留在文件管理中，解除配对，可以再与 Agent 配对。");
  });

  it("says nothing about storage when no node goes through the server", () => {
    render(
      <ServerCardDeleteForm serverId="srv_1" serverName="prod" looking={false} deleteAction={vi.fn()} onCancel={vi.fn()}
        deleteState={{ relatedStorageCount: 0, relatedStorage: [] }} />,
    );
    expect(screen.getByRole("group", { name: /prod/ })).not.toHaveTextContent("经这台服务器访问");
    expect(screen.queryByRole("list")).toBeNull();
  });
});
