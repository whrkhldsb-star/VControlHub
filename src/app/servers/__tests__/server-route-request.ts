import { EXPECTED_TEAM_HEADER, encodeExpectedTeam } from "@/lib/http/expected-team";
import { POST as create } from "@/app/api/servers/route";
import { PATCH as update, DELETE as remove } from "@/app/api/servers/[id]/route";
import { POST as sshKey } from "@/app/api/servers/ssh-keys/route";
import { POST as toggle } from "@/app/api/servers/[id]/toggle/route";
import { POST as hostKey } from "@/app/api/servers/[id]/host-key/route";
import { POST as batch } from "@/app/api/servers/batch-disable/route";
import { PATCH as gateway } from "@/app/api/servers/[id]/direct-gateway/route";
import { POST as agent } from "@/app/api/servers/[id]/agent/route";

export const routes = {
  create, update, delete: remove, toggle, "ssh-key": sshKey, "host-key": hostKey,
  "direct-gateway": gateway, "batch-disable": batch, reinstall: agent, "install-command": agent,
};

export async function serverRequest(operation: keyof typeof routes, data: FormData) {
  const id = String(data.get("serverId") ?? "srv_1");
  const headers = new Headers({ cookie: "vps-locale=zh" });
  if (data.has("expectedTeamId")) {
    headers.set(EXPECTED_TEAM_HEADER, encodeExpectedTeam(String(data.get("expectedTeamId")) || null));
  }
  const method = operation === "delete" ? "DELETE" : operation === "direct-gateway" || operation === "update" ? "PATCH" : "POST";
  const fields = Object.fromEntries(data);
  let body: BodyInit;
  switch (operation) {
    case "ssh-key": {
      body = new URLSearchParams();
      for (const [key, value] of data) body.set(key, String(value));
      headers.set("content-length", String(body.toString().length));
      break;
    }
    case "host-key":
      body = JSON.stringify({ ...fields, confirmHostKey: fields.confirmHostKey === "on" });
      break;
    case "batch-disable":
      body = JSON.stringify({ serverIds: data.getAll("serverIds"), enabled: fields.enabled === "true" });
      break;
    case "delete":
      body = JSON.stringify({ ...fields, confirmDelete: fields.confirmDelete === "true" });
      break;
    case "direct-gateway":
      body = JSON.stringify({ enabled: fields.enabledDirectGateway === "true", protocol: fields.directGatewayProtocol, domain: fields.directGatewayDomain });
      break;
    case "reinstall":
    case "install-command":
      body = JSON.stringify({ operation });
      break;
    default:
      body = JSON.stringify(fields);
  }
  const request = new Request(`http://local/api/servers/${id}/${operation}`, { method, headers, body });
  const response = await routes[operation](request, { params: Promise.resolve({ id }) });
  return { status: response.status, ...await response.json() };
}
