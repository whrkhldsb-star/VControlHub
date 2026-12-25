import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/api-client-error";
import { createSshTerminalConnection, type SshTerminalConnectionOptions } from "../ssh-terminal-connection";

function setup(fetchHandshakeToken: () => Promise<string>) {
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    send: (data: string) => sent.push(data),
    close: vi.fn(),
    onmessage: null as WebSocket["onmessage"],
  } as unknown as WebSocket;
  const createSocket = vi.fn(() => socket);
  const write = vi.fn<SshTerminalConnectionOptions["terminal"]["write"]>();
  const onState = vi.fn();
  const connection = createSshTerminalConnection({
    serverId: "server",
    terminal: { cols: 80, rows: 24, buffer: { active: { type: "normal" } }, write },
    fitGrid: vi.fn(),
    keepAlive: () => true,
    fetchHandshakeToken,
    location: { protocol: "https:", host: "example.test" },
    t: (key) => key,
    onState,
    onSession: vi.fn(),
    onInputOverflow: vi.fn(),
    createSocket,
  });
  return { connection, socket, createSocket, onState, sent, write };
}

describe("SSH terminal attempt ownership", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for manual reconnect only for the specific unconfigured gateway response", async () => {
    vi.useFakeTimers();
    const token = vi.fn().mockRejectedValue(new ApiError(503, { code: "SSH_GATEWAY_NOT_CONFIGURED" }));
    const { connection, onState } = setup(token);
    connection.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "sshTerminalModal.gatewayMissing", waitingForUser: true, retryAt: null,
    }));
    connection.wake();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(token).toHaveBeenCalledTimes(1);
    token.mockRejectedValueOnce(new ApiError(503, { code: "EXTERNAL_SERVICE_ERROR" }));
    connection.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(token).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "sshTerminalModal.errTokenFetchFailed", waitingForUser: false, retryAt: expect.any(Number),
    }));
    connection.dispose();
  });

  it("ignores an obsolete handshake even when it resolves after the next attempt opens", async () => {
    let finish!: (token: string) => void;
    const first = new Promise<string>((resolve) => { finish = resolve; });
    const handshake = vi.fn().mockReturnValueOnce(first).mockResolvedValue("new");
    const { connection, createSocket } = setup(handshake);
    connection.start();
    connection.wake();
    connection.reconnect();
    await Promise.resolve();
    finish("old");
    await first;
    expect(handshake).toHaveBeenCalledTimes(2);
    expect(createSocket).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("handshake=new"));
    connection.dispose();
  });

  it("cannot start another socket after disposal during authentication", async () => {
    const { connection, createSocket, onState } = setup(async () => "token");
    connection.start();
    connection.dispose();
    connection.wake();
    connection.reconnect();
    await Promise.resolve();
    expect(createSocket).not.toHaveBeenCalled();
    expect(onState).toHaveBeenCalledOnce();
  });

  it("retires pending output acknowledgements and late renderer callbacks with the socket", async () => {
    vi.useFakeTimers();
    const { connection, sent, socket, write } = setup(async () => "token");
    connection.start();
    await Promise.resolve();
    const output = new MessageEvent("message", { data: JSON.stringify({ type: "output", data: btoa("hello") }) });
    socket.onmessage?.(output);
    socket.onmessage?.(output);
    write.mock.calls[0]![1]!();
    connection.dispose();
    write.mock.calls[1]![1]!();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([]);
    expect(socket.close).toHaveBeenCalledOnce();
  });
});
