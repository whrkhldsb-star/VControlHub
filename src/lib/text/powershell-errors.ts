const MARK = "#< CLIXML";
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };

/** Text of a CLIXML element: XML entities, then the `_x000D_` form PowerShell writes characters in that XML cannot carry. */
function elementText(xml: string): string {
  return xml
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|amp|quot|apos));/gi, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name) return ENTITIES[name.toLowerCase()]!;
      const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
}

/**
 * What PowerShell had to say, as a console shows it. Started with `-EncodedCommand`, as the platform starts its own
 * programs for the Windows Agent, it writes its errors to stderr as serialized objects (`#< CLIXML` and one line of XML),
 * whatever output format it is asked for: a service that could not be stopped was reported as "#< CLIXML". Errors and
 * warnings are kept, progress is dropped; text of other programs around it stays as it is.
 */
export function plainPowerShellErrors(stderr: string): string {
  if (!stderr.includes(MARK)) return stderr;
  // The XML may be cut at the output limit: what is there is read.
  return stderr.replace(/#< CLIXML\s*((?:<Objs\b[\s\S]*?(?:<\/Objs>\s*|$))*)/g, (_, blocks: string) => {
    let text = "";
    for (const [, stream, xml] of blocks.matchAll(/<S S="(Error|Warning|Information|Verbose|Debug)">([\s\S]*?)<\/S>/gi)) {
      const said = elementText(xml!);
      // Errors come in pieces that carry their own line ends, the other streams in whole messages.
      text += /^error$/i.test(stream!) || /\n$/.test(said) ? said : `${said}\n`;
    }
    return text.replace(/\r\n?/g, "\n");
  });
}
