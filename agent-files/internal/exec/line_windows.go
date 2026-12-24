package exec

import (
	"encoding/base64"
	"encoding/binary"
	"regexp"
	"strings"
	"unicode/utf16"
)

// Capabilities are what the hub may count on besides running a command.
var Capabilities = []string{"long-powershell"}

// cmd.exe refuses a longer line, whatever is in it.
const lineLimit = 8191

const programVariable = "VCH_PROGRAM"

var encodedProgram = regexp.MustCompile(`^(powershell\.exe(?: [-\w]+)*) -EncodedCommand ([A-Za-z0-9+/]+=*)$`)

// commandLine is what CreateProcess starts for a command, and its environment.
//
// Encoded, a PowerShell program takes nearly three times its length, so one of
// 3,000 characters already fills the line. A longer one travels beside the line,
// in the environment, and ends with the exit code -EncodedCommand would have.
func commandLine(command string, env []string) (string, []string) {
	line := func(command string) string { return `cmd.exe /d /s /c "chcp 65001 >nul & ` + command + `"` }
	form := encodedProgram.FindStringSubmatch(command)
	if form == nil || len(line(command)) <= lineLimit {
		return line(command), env
	}
	raw, err := base64.StdEncoding.DecodeString(form[2])
	if err != nil || len(raw)%2 != 0 {
		return line(command), env
	}
	units := make([]uint16, len(raw)/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(raw[2*i:])
	}
	program := string(utf16.Decode(units))
	if strings.ContainsRune(program, 0) {
		return line(command), env
	}
	return line(form[1] + ` -Command ". ([scriptblock]::Create($env:` + programVariable + `))"`),
		append(env, programVariable+"="+program+"\n\nif (-not $?) { exit 1 }")
}
